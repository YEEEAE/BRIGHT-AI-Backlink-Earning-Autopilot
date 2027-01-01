// Article generation: APPROVED statistics only, every number cited to its
// original source. Internal links and branding come from tenant config —
// this product has no hardcoded dependency on any host site's routes.
// Publication additionally requires a reviewer role, a passing editorial
// validation for the exact current snapshot and an active version-bound
// editorial approval (P08 §7) — enforced here at the service layer.
import { escapeHtml } from '../core/security.mjs';
import { err } from '../core/errors.mjs';
import { articleCanonical, buildSeo } from './seo.mjs';
import { assertActorPermission } from '../content/authority.mjs';
import { computeArticleHashes } from '../content/constants.mjs';
import {
  invalidateActiveApprovals, verifyReportIntegrity, sameHashes,
} from '../content/approval.mjs';

function safeHttps(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function safeInternalPath(value) {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('..')) return null;
  if (/[?#]/.test(value) || !/^\/[A-Za-z0-9\-._~/]*$/.test(value)) return null;
  return value;
}

// config.internalLinks: [{ keywords: [...], label, path }] supplied per tenant.
// Only contextually matching links are returned; there is no arbitrary
// last-link fallback (a non-matching page gets no related links section).
export function productLinksFor(topic, statistics, internalLinks = []) {
  const haystack = (`${topic.title || ''} ${topic.slug || ''} `
    + `${statistics.map((s) => s.metric_name || '').join(' ')}`).toLowerCase();
  const seen = new Set();
  const links = [];
  for (const entry of Array.isArray(internalLinks) ? internalLinks : []) {
    if (!entry || typeof entry !== 'object') continue;
    const path = safeInternalPath(entry.path);
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    if (!path || !label || seen.has(path)) continue;
    const keywords = Array.isArray(entry.keywords) ? entry.keywords : [];
    if (!keywords.some((k) => haystack.includes(String(k).toLowerCase()))) continue;
    seen.add(path);
    links.push({ path, label, keywords });
  }
  return links;
}

function renderArticle({ topic, statistics, sourcesById, productLinks, siteOrigin, brandName }) {
  const rows = statistics.map((s, i) => {
    const source = sourcesById.get(s.source_id);
    const href = safeHttps(s.source_url) || '#';
    return `<tr><td>${escapeHtml(s.metric_name)}</td>`
      + `<td>${escapeHtml(s.metric_value)} ${escapeHtml(s.metric_unit)}</td>`
      + `<td>${escapeHtml(s.geography || '—')}</td>`
      + `<td>${escapeHtml((s.publication_date || '').slice(0, 4) || '—')}</td>`
      + `<td>${escapeHtml(s.sample_size ?? 'غير مذكور')}</td>`
      + `<td><a href="${escapeHtml(href)}" rel="noopener">[${i + 1}] ${escapeHtml(source?.publisher || 'المصدر')}</a></td></tr>`;
  }).join('\n');

  const findings = statistics.map((s, i) => {
    const source = sourcesById.get(s.source_id);
    const href = safeHttps(s.source_url) || '#';
    return `<li><strong>${escapeHtml(s.metric_value)} ${escapeHtml(s.metric_unit)}</strong> — `
      + `${escapeHtml(s.metric_name)}`
      + (s.population ? ` (${escapeHtml(s.population)}${s.geography ? `، ${escapeHtml(s.geography)}` : ''})` : '')
      + ` <a href="${escapeHtml(href)}" rel="noopener">[${i + 1}]</a>`
      + (source ? ` — ${escapeHtml(source.publisher)}` : '')
      + `</li>`;
  }).join('\n');

  // Preserve the original citation number when filtering statistics that
  // carry methodology text (defect: filtered index shifted [n] references).
  const methodology = statistics
    .map((s, i) => (s.methodology ? `<li>[${i + 1}] ${escapeHtml(s.methodology)}</li>` : null))
    .filter(Boolean).join('\n');

  const productHtml = productLinks.map((p) =>
    `<li><a href="${escapeHtml(`${siteOrigin}${p.path}`)}">${escapeHtml(p.label)}</a></li>`).join('\n');

  const lang = topic.language || 'ar';
  const dir = String(lang).startsWith('ar') ? 'rtl' : 'ltr';

  return [
    `<article lang="${escapeHtml(lang)}" dir="${dir}">`,
    `<h1>${escapeHtml(topic.title)}: إحصائيات موثقة بالمصادر</h1>`,
    `<p>تجمع هذه الصفحة إحصائيات منشورة من جهاتها الأصلية حول ${escapeHtml(topic.title)}، `
      + `مع ربط كل رقم بمصدره وسياق قياسه. ${escapeHtml(brandName)} ليست الجهة التي أجرت هذه الدراسات؛ `
      + `دورها هنا التوثيق والربط والتحقق من تطابق الرقم مع مصدره.</p>`,
    `<h2>أهم النتائج</h2><ul>${findings}</ul>`,
    `<h2>جدول الإحصائيات</h2>`,
    `<table><thead><tr><th>المؤشر</th><th>القيمة</th><th>النطاق الجغرافي</th>`
      + `<th>سنة النشر</th><th>حجم العينة</th><th>المصدر الأصلي</th></tr></thead>`
      + `<tbody>${rows}</tbody></table>`,
    methodology
      ? `<h2>المنهجية والقيود</h2><ul>${methodology}</ul>`
        + `<p>تختلف تعريفات المؤشرات ومجتمعات الدراسة بين المصادر؛ لا تُقارن الأرقام مباشرة دون قراءة منهجية كل دراسة.</p>`
      : '',
    productHtml ? `<h2>روابط ذات علاقة</h2><ul>${productHtml}</ul>` : '',
    `</article>`,
  ].filter(Boolean).join('\n');
}

export function createArticleService({
  repos, config, now = () => new Date(), audit = null, transaction = null, txService = null,
}) {
  const logAudit = audit || (async () => {});
  const inTransaction = () => Boolean(repos.store?.inTransaction);

  async function approvedStatistics(topicId) {
    return (await repos.statistics.byTopic(topicId))
      .filter((s) => s.verification_status === 'APPROVED_FOR_PUBLICATION');
  }

  async function generateArticle(topicId, options = {}) {
    if (inTransaction() || !transaction || !txService) return _generateArticleImpl(topicId, options);
    return transaction((txCtx) => txService(txCtx)._generateArticleImpl(topicId, options));
  }

  async function _generateArticleImpl(topicId, { actor, slug = null }) {
    const topic = await repos.topics.byId(topicId);
    if (!topic) throw err.notFound('topic');
    const statistics = await approvedStatistics(topicId);
    if (!statistics.length) {
      throw err.conflict('no APPROVED_FOR_PUBLICATION statistics for this topic; article not generated');
    }
    const articleSlug = slug || `${topic.slug}-statistics`;
    const sourcesById = new Map((await repos.sources.list()).map((s) => [s.id, s]));
    const productLinks = productLinksFor(topic, statistics, config.internalLinks || []);
    const content = renderArticle({
      topic, statistics, sourcesById, productLinks, siteOrigin: config.siteOrigin, brandName: config.brandName,
    });

    const existing = await repos.articles.bySlug(articleSlug, topic.language);
    let article;
    if (existing) {
      // Refresh path: new version, same slug + canonical (spec §11).
      await repos.articles.addRevision(existing, 'regenerated from approved statistics', actor);
      const invalidations = await invalidateActiveApprovals(repos.store, existing.id, {
        reason: 'legacy article regeneration changed content; prior approval invalidated',
        actor, now,
      });
      if (invalidations.length) {
        await logAudit('article', existing.id, 'editorial_approval_invalidated', actor, 'ok', {
          approval_ids: invalidations.map((r) => r.approval_id),
        });
      }
      // Optimistic concurrency: only regenerate from the exact version read.
      // A concurrent regeneration/publication that already changed the row
      // makes this update match zero rows and the transaction rolls back.
      const bumped = await repos.store.updateWhere('research_articles', [
        ['id', 'eq', existing.id],
        ['article_version', 'eq', existing.article_version],
      ], {
        content_html: content,
        article_version: existing.article_version + 1,
        publication_status: existing.publication_status === 'published' ? 'in_review' : existing.publication_status,
        last_reviewed_at: now().toISOString(),
      });
      if (bumped.length !== 1) {
        throw err.conflict('article changed concurrently during regeneration; retry');
      }
      article = bumped[0];
      await repos.articles.unlinkAll(article.id);
    } else {
      article = await repos.articles.create({
        topic_id: topicId,
        title: `${topic.title}: إحصائيات موثقة بالمصادر`,
        slug: articleSlug,
        description: `إحصائيات ${topic.title} من مصادرها الأصلية مع المنهجية وحجم العينة وسنة القياس، محدثة وموثقة.`,
        content_html: content,
        language: topic.language,
        canonical_url: articleCanonical(config.siteOrigin, articleSlug),
      });
    }
    for (let i = 0; i < statistics.length; i += 1) {
      await repos.articles.linkStatistic(article.id, statistics[i].id, i + 1);
    }
    const seo = buildSeo({ siteOrigin: config.siteOrigin, brandName: config.brandName, article, topic, statistics });
    article = await repos.articles.update(article.id, { seo });
    await repos.log('article', article.id, 'generate', actor, 'ok',
      { version: article.article_version, statistics: statistics.length });
    return article;
  }

  async function publishArticle(articleId, options = {}) {
    if (inTransaction() || !transaction || !txService) return _publishArticleImpl(articleId, options);
    return transaction((txCtx) => txService(txCtx)._publishArticleImpl(articleId, options));
  }

  async function _publishArticleImpl(articleId, { actor, role = null }) {
    // Service-layer reviewer RBAC: routes also check, but the gate must hold
    // for every caller.
    await assertActorPermission(repos.store, {
      actor, role, permission: 'article:approve_publication',
    });
    const article = await repos.articles.byId(articleId);
    if (!article) throw err.notFound('article');

    // Re-check at publish time: every cited statistic must still be approved.
    const links = await repos.articles.statisticsOf(articleId);
    if (!links.length) throw err.conflict('article cites no statistics');
    const linkedIds = new Set(links.map((l) => l.statistic_id));
    for (const link of links) {
      const s = await repos.statistics.byId(link.statistic_id);
      if (!s || s.verification_status !== 'APPROVED_FOR_PUBLICATION') {
        throw err.conflict(`statistic ${link.statistic_id} is not approved; publish refused`);
      }
    }

    // Claim map gate: legacy articles have no claim map and cannot publish.
    const claims = await repos.store.select('research_article_claims', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', article.article_version]],
      orderBy: [['claim_key', 'asc']],
    });
    if (!claims.length) {
      throw err.conflict('article has no claim map; editorial approval required; publish refused');
    }
    for (const claim of claims) {
      if (claim.mandatory && claim.verification_status !== 'APPROVED') {
        throw err.conflict(`claim ${claim.claim_key} is ${claim.verification_status}, not APPROVED; publish refused`);
      }
      if (claim.claim_type === 'quantitative') {
        if (!claim.statistic_id || !linkedIds.has(claim.statistic_id)) {
          throw err.conflict(`claim ${claim.claim_key} references a statistic not linked to the article; publish refused`);
        }
      }
    }

    const hashes = computeArticleHashes(article, claims);
    const runs = await repos.store.select('research_editorial_validation_runs', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', article.article_version]],
    });
    const passing = runs.filter((run) => run.decision === 'pass' && sameHashes(run, hashes));
    if (!passing.length) {
      throw err.conflict('editorial validation has not passed for the current content snapshot; publish refused');
    }
    verifyReportIntegrity(passing.at(-1));

    const approvals = await repos.store.select('research_article_approvals', {
      where: [
        ['article_id', 'eq', articleId],
        ['article_version', 'eq', article.article_version],
        ['snapshot_sha256', 'eq', hashes.snapshot_sha256],
        ['decision', 'eq', 'APPROVED'],
      ],
      orderBy: [['created_at', 'desc']],
    });
    let activeApproval = null;
    for (const approval of approvals) {
      const invalidated = await repos.store.select('research_article_approval_invalidations', {
        where: [['approval_id', 'eq', approval.id]], limit: 1,
      });
      if (invalidated.length) continue;
      if (!approval.validation_run_id) continue;
      const boundRun = await repos.store.get('research_editorial_validation_runs', approval.validation_run_id);
      if (!boundRun || boundRun.decision !== 'pass' || !sameHashes(boundRun, hashes)) continue;
      if (boundRun.report_hash !== approval.validation_report_hash) continue;
      verifyReportIntegrity(boundRun);
      activeApproval = approval;
      break;
    }
    if (!activeApproval) {
      throw err.conflict('no active editorial approval for this article version and content snapshot; publish refused');
    }

    const timestamp = now();
    const patch = {
      publication_status: 'published',
      published_at: article.published_at || timestamp.toISOString(),
      last_reviewed_at: timestamp.toISOString(),
      next_review_at: new Date(timestamp.getTime() + 30 * 24 * 3600 * 1000).toISOString(),
    };
    // Conditional publication: the row must still be at the exact version and
    // snapshot that was validated/approved. If a concurrent regeneration
    // changed the article after validation, zero rows match and publication is
    // refused instead of publishing an unapproved version.
    let published = null;
    if (typeof repos.store.updateWhere === 'function') {
      const rows = await repos.store.updateWhere('research_articles', [
        ['id', 'eq', articleId],
        ['article_version', 'eq', article.article_version],
      ], patch);
      if (rows.length !== 1) {
        throw err.conflict('article changed during publication; the approved version is stale; publish refused');
      }
      published = rows[0];
    } else {
      published = await repos.articles.update(articleId, patch);
    }
    // Post-update snapshot confirmation inside the same transaction.
    const afterArticle = await repos.articles.byId(articleId);
    const afterClaims = await repos.store.select('research_article_claims', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', published.article_version]],
      orderBy: [['claim_key', 'asc']],
    });
    const afterHashes = computeArticleHashes(afterArticle, afterClaims);
    if (afterHashes.snapshot_sha256 !== hashes.snapshot_sha256
      || afterArticle.article_version !== article.article_version) {
      throw err.conflict('article content changed during publication; publish refused');
    }
    await repos.log('article', articleId, 'publish', actor, 'ok', {
      canonical: published.canonical_url,
      article_version: published.article_version,
      approval_id: activeApproval.id,
      snapshot_sha256: hashes.snapshot_sha256,
    });
    return published;
  }

  return {
    generateArticle, publishArticle, approvedStatistics,
    _generateArticleImpl, _publishArticleImpl,
  };
}
