// Version-bound editorial approval (P08 §5/§7). Approvals are append-only rows
// bound to the exact article version and content/SEO/claim snapshot hashes,
// decided only by a reviewer with a passing deterministic validation run for
// that same snapshot. A later content change invalidates the approval by
// recording an append-only invalidation row; the approval itself is never
// edited or deleted.
import { err } from '../core/errors.mjs';
import { stableStringify } from '../core/outbox.mjs';
import { assertActorPermission } from './authority.mjs';
import {
  APPROVAL_DECISIONS, computeArticleHashes, sha256Hex,
} from './constants.mjs';

export function sameHashes(run, hashes) {
  return run.content_sha256 === hashes.content_sha256
    && run.seo_sha256 === hashes.seo_sha256
    && run.claim_map_hash === hashes.claim_map_hash
    && run.snapshot_sha256 === hashes.snapshot_sha256;
}

export function verifyReportIntegrity(run) {
  if (!run?.report || typeof run.report !== 'object') {
    throw err.conflict('validation run has no stored report');
  }
  const copy = { ...run.report };
  delete copy.report_hash;
  const recomputed = sha256Hex(stableStringify(copy));
  if (recomputed !== run.report_hash) {
    throw err.conflict('validation report integrity mismatch');
  }
}

export async function invalidateActiveApprovals(store, articleId, {
  reason, actor, now = () => new Date(),
}) {
  const cleanReason = typeof reason === 'string' && reason.trim()
    ? reason.trim().slice(0, 1000)
    : 'article content changed; prior approval no longer valid';
  const cleanActor = typeof actor === 'string' && actor.trim() ? actor.trim() : 'system';
  const approvals = await store.select('research_article_approvals', {
    where: [['article_id', 'eq', articleId], ['decision', 'eq', 'APPROVED']],
    orderBy: [['created_at', 'asc']],
  });
  const invalidated = [];
  for (const approval of approvals) {
    const existing = await store.select('research_article_approval_invalidations', {
      where: [['approval_id', 'eq', approval.id]], limit: 1,
    });
    if (existing.length) continue;
    const ts = now().toISOString();
    const result = await store.insertIfAbsent('research_article_approval_invalidations', {
      approval_id: approval.id,
      article_id: articleId,
      article_version: approval.article_version,
      reason: cleanReason,
      invalidated_by: cleanActor,
      invalidated_at: ts,
    }, ['tenant_id', 'approval_id']);
    if (result.inserted) invalidated.push(result.row);
  }
  return invalidated;
}

export function createApprovalService({
  store, repos, now = () => new Date(), log, transaction = null, txService = null,
}) {
  const audit = log || (async () => {});

  async function currentSnapshot(articleId) {
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    const claims = await store.select('research_article_claims', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', article.article_version]],
      orderBy: [['claim_key', 'asc']],
    });
    const links = await repos.articles.statisticsOf(articleId);
    const statistics = [];
    for (const link of links) {
      const stat = await repos.statistics.byId(link.statistic_id);
      statistics.push({ link, statistic: stat });
    }
    const hashes = computeArticleHashes(article, claims);
    return { article, claims, links, statistics, hashes };
  }

  async function validationRuns(articleId, version) {
    return store.select('research_editorial_validation_runs', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', version]],
      orderBy: [['created_at', 'asc'], ['id', 'asc']],
    });
  }

  async function passingRunFor(articleId, version, hashes) {
    const runs = await validationRuns(articleId, version);
    const matching = runs.filter((run) => run.decision === 'pass' && sameHashes(run, hashes));
    if (!matching.length) return null;
    const latest = matching.at(-1);
    verifyReportIntegrity(latest);
    return latest;
  }

  async function decide(articleId, options = {}) {
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).decide(articleId, options));
    }
    const { decision, actor, role = null, notes = null } = options;
    if (!APPROVAL_DECISIONS.includes(decision)) {
      throw err.validation('decision must be APPROVED or REJECTED');
    }
    const permission = decision === 'APPROVED' ? 'article:approve_publication' : 'article:reject_publication';
    const resolved = await assertActorPermission(store, { actor, role, permission });
    const cleanNotes = typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 2000) : null;
    if (decision === 'REJECTED' && (!cleanNotes || cleanNotes.length < 4)) {
      throw err.validation('rejection requires a note of at least 4 characters');
    }
    const { article, claims, statistics, hashes } = await currentSnapshot(articleId);

    const existing = (await store.select('research_article_approvals', {
      where: [
        ['article_id', 'eq', articleId],
        ['article_version', 'eq', article.article_version],
        ['snapshot_sha256', 'eq', hashes.snapshot_sha256],
        ['decision', 'eq', decision],
      ],
      limit: 1,
    }))[0];
    if (existing) return { ...existing, deduplicated: true };

    let validationRun = null;
    let reportHash;
    if (decision === 'APPROVED') {
      if (!claims.length) {
        throw err.conflict('article has no claim map; editorial approval refused');
      }
      for (const claim of claims) {
        if (claim.mandatory && claim.verification_status !== 'APPROVED') {
          throw err.conflict(`claim ${claim.claim_key} is ${claim.verification_status}, not APPROVED; approval refused`);
        }
      }
      for (const { link, statistic } of statistics) {
        if (!statistic || statistic.verification_status !== 'APPROVED_FOR_PUBLICATION') {
          throw err.conflict(`statistic ${link.statistic_id} is not approved; approval refused`);
        }
      }
      if (!statistics.length) throw err.conflict('article cites no statistics; approval refused');
      validationRun = await passingRunFor(articleId, article.article_version, hashes);
      if (!validationRun) {
        throw err.conflict('editorial validation has not passed for the current content snapshot; approval refused');
      }
      reportHash = validationRun.report_hash;
    } else {
      const runs = await validationRuns(articleId, article.article_version);
      validationRun = runs.at(-1) || null;
      if (validationRun) verifyReportIntegrity(validationRun);
      reportHash = validationRun?.report_hash || sha256Hex(`rejected:${hashes.snapshot_sha256}`);
    }

    const decidedAt = now().toISOString();
    // Concurrent duplicate submissions resolve through the unique constraint
    // and return the existing approval instead of erroring or duplicating.
    const result = await store.insertIfAbsent('research_article_approvals', {
      article_id: articleId,
      article_version: article.article_version,
      content_sha256: hashes.content_sha256,
      seo_sha256: hashes.seo_sha256,
      claim_map_hash: hashes.claim_map_hash,
      snapshot_sha256: hashes.snapshot_sha256,
      claim_count: claims.length,
      validation_run_id: validationRun?.id || null,
      validation_report_hash: reportHash,
      decision,
      reviewer: resolved.actor,
      reviewer_role: 'reviewer',
      notes: cleanNotes,
      decided_at: decidedAt,
    }, ['tenant_id', 'article_id', 'article_version', 'snapshot_sha256', 'decision']);
    const row = result.row;
    if (!result.inserted) return { ...row, deduplicated: true };
    // Concurrency guard: if the article/claims changed between snapshot read
    // and approval insert, abort the transaction so a stale approval is never
    // persisted as active.
    const after = await currentSnapshot(articleId);
    if (after.hashes.snapshot_sha256 !== hashes.snapshot_sha256
      || after.article.article_version !== article.article_version) {
      throw err.conflict('article content changed during approval; review the new snapshot and retry');
    }
    await audit('article', articleId, 'editorial_approval', resolved.actor, decision, {
      approval_id: row.id,
      article_version: article.article_version,
      snapshot_sha256: hashes.snapshot_sha256,
      validation_run_id: row.validation_run_id,
      notes: cleanNotes,
    });
    return row;
  }

  async function activeApprovalFor(articleId, article, claims, hashes) {
    const approvals = await store.select('research_article_approvals', {
      where: [
        ['article_id', 'eq', articleId],
        ['article_version', 'eq', article.article_version],
        ['snapshot_sha256', 'eq', hashes.snapshot_sha256],
        ['decision', 'eq', 'APPROVED'],
      ],
      orderBy: [['created_at', 'desc']],
    });
    for (const approval of approvals) {
      const invalidation = await store.select('research_article_approval_invalidations', {
        where: [['approval_id', 'eq', approval.id]], limit: 1,
      });
      if (!invalidation.length) return approval;
    }
    return null;
  }

  async function currentApproval(articleId) {
    const { article, claims, hashes } = await currentSnapshot(articleId);
    const approval = await activeApprovalFor(articleId, article, claims, hashes);
    const validation = await passingRunFor(articleId, article.article_version, hashes);
    return {
      article_id: article.id,
      article_version: article.article_version,
      hashes,
      active_approval: approval,
      passing_validation_run_id: validation?.id || null,
    };
  }

  async function listApprovals(articleId, { page = 1, per_page = 20 } = {}) {
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    const size = Math.min(100, Math.max(1, Number(per_page) || 20));
    const currentPage = Math.max(1, Number(page) || 1);
    const total = await store.count('research_article_approvals', {
      where: [['article_id', 'eq', articleId]],
    });
    const rows = await store.select('research_article_approvals', {
      where: [['article_id', 'eq', articleId]],
      orderBy: [['created_at', 'desc'], ['id', 'desc']],
      limit: size, offset: (currentPage - 1) * size,
    });
    const ids = rows.map((r) => r.id);
    let invalidations = [];
    if (ids.length) {
      invalidations = await store.select('research_article_approval_invalidations', {
        where: [['approval_id', 'in', ids]],
      });
    }
    const byApproval = new Map(invalidations.map((inv) => [inv.approval_id, inv]));
    return {
      data: rows.map((row) => ({
        ...row,
        invalidated: byApproval.has(row.id),
        invalidation: byApproval.get(row.id) || null,
      })),
      pagination: { page: currentPage, per_page: size, total },
    };
  }

  // Article ids whose current published snapshot still carries an active
  // approval; used to gate sitemap inclusion.
  async function approvedArticleIds() {
    const articles = await store.select('research_articles', {
      where: [['publication_status', 'eq', 'published']],
    });
    const ids = new Set();
    for (const article of articles) {
      const claims = await store.select('research_article_claims', {
        where: [['article_id', 'eq', article.id], ['article_version', 'eq', article.article_version]],
      });
      const hashes = computeArticleHashes(article, claims);
      const approval = await activeApprovalFor(article.id, article, claims, hashes);
      if (approval) ids.add(article.id);
    }
    return ids;
  }

  async function invalidate(articleId, options = {}) {
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).invalidate(articleId, options));
    }
    const { reason, actor, role = null } = options;
    const resolved = await assertActorPermission(store, {
      actor, role, permission: 'article:approve_publication',
    });
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    const rows = await invalidateActiveApprovals(store, articleId, {
      reason, actor: resolved.actor, now,
    });
    if (rows.length) {
      await audit('article', articleId, 'editorial_approval_invalidated', resolved.actor, 'ok', {
        invalidation_ids: rows.map((r) => r.id), reason,
      });
    }
    return rows;
  }

  return {
    decide,
    currentApproval,
    listApprovals,
    approvedArticleIds,
    invalidate,
    currentSnapshot,
    passingRunFor,
  };
}
