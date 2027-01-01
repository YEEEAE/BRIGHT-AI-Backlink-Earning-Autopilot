// Brief-driven article generation (P08 §4). Consumes only an approved content
// brief and APPROVED_FOR_PUBLICATION statistics, emits the durable claim map
// (quantitative claims tied to statistics, qualitative claims tied to evidence
// or explicitly left EVIDENCE_REQUIRED), bumps the article version on refresh
// and invalidates prior approvals. It never approves claims, runs editorial
// approval or publishes — those remain human, reviewer-gated steps.
import { escapeHtml } from '../core/security.mjs';
import { err } from '../core/errors.mjs';
import { articleCanonical, buildSeo } from '../research/seo.mjs';
import { approvedInternalLinks, siteOriginUrl } from './briefs.mjs';
import { claimFromStatistic, claimFromRequiredClaim } from './claims.mjs';
import { assertActorPermission } from './authority.mjs';
import { invalidateActiveApprovals } from './approval.mjs';

const CANONICAL_SLUG = /^\/research\/([a-z0-9]+(?:-[a-z0-9]+)*)\/$/;

function slugFromCanonical(canonical) {
  let url;
  try { url = new URL(canonical); } catch { throw err.validation('brief proposed_canonical is not a valid URL'); }
  const match = url.pathname.match(CANONICAL_SLUG);
  if (!match) throw err.validation('brief proposed_canonical is not an approved /research/<slug>/ destination');
  return match[1];
}

function directionFor(language) {
  return String(language || 'ar').startsWith('ar') ? 'rtl' : 'ltr';
}

function renderFromBrief({
  brief, statistics, sourcesById, claims, productLinks, siteOrigin, brandName,
}) {
  const lang = brief.language;
  const dir = directionFor(lang);
  const title = brief.title.trim();
  const quantitative = claims
    .filter((c) => c.claim_type === 'quantitative' && c.citation_no)
    .sort((a, b) => a.citation_no - b.citation_no);
  const qualitative = claims.filter((c) => c.claim_type === 'qualitative');

  const findings = quantitative.map((claim) =>
    `<li><strong>${escapeHtml(claim.claim_text)}</strong> `
    + `<a href="${escapeHtml(claim.source_url)}" rel="noopener">[${claim.citation_no}]</a></li>`).join('\n');

  const rows = statistics.map((s, i) => {
    const source = sourcesById.get(s.source_id);
    const year = (s.publication_date || '').slice(0, 4) || '—';
    const sample = s.sample_size ?? 'غير مذكور';
    return `<tr><td>${escapeHtml(s.metric_name)}</td>`
      + `<td>${escapeHtml(s.metric_value)} ${escapeHtml(s.metric_unit)}</td>`
      + `<td>${escapeHtml(s.geography || '—')}</td>`
      + `<td>${escapeHtml(year)}</td>`
      + `<td>${escapeHtml(sample)}</td>`
      + `<td><a href="${escapeHtml(s.source_url)}" rel="noopener">[${i + 1}] ${escapeHtml(source?.publisher || 'المصدر')}</a></td></tr>`;
  }).join('\n');

  const evidenceNotes = qualitative.length
    ? `<h2>ملاحظات الأدلة</h2><ul>${qualitative.map((claim) => {
      const parts = [`<strong>${escapeHtml(claim.claim_text)}</strong>`];
      if (claim.evidence_excerpt) parts.push(escapeHtml(claim.evidence_excerpt));
      if (claim.source_url) parts.push(`<a href="${escapeHtml(claim.source_url)}" rel="noopener">المصدر</a>`);
      return `<li>${parts.join(' — ')}</li>`;
    }).join('\n')}</ul>`
    : '';

  // Methodology entries keep the ORIGINAL citation number of their statistic
  // even when earlier statistics have no methodology text.
  const methodologyItems = statistics
    .map((s, i) => (s.methodology ? `<li>[${i + 1}] ${escapeHtml(s.methodology)}</li>` : null))
    .filter(Boolean).join('\n');
  const methodology = `<h2>المنهجية والقيود</h2>`
    + (methodologyItems ? `<ul>${methodologyItems}</ul>` : '')
    + '<p>تختلف تعريفات المؤشرات ومجتمعات الدراسة بين المصادر؛ لا تُقارن الأرقام مباشرة دون قراءة منهجية كل دراسة.</p>';

  const related = productLinks.length
    ? `<h2>روابط ذات علاقة</h2><ul>${productLinks.map((p) =>
      `<li><a href="${escapeHtml(`${siteOrigin}${p.path}`)}">${escapeHtml(p.label)}</a></li>`).join('\n')}</ul>`
    : '';

  const intro = `<p>تجمع هذه الصفحة أدلة موثقة حول ${escapeHtml(brief.primary_subject)}`
    + `${brief.intended_audience ? ` لجمهور ${escapeHtml(brief.intended_audience)}` : ''}، `
    + `مع ربط كل رقم بمصدره وسياق قياسه. ${escapeHtml(brandName)} ليست الجهة التي أجرت هذه الدراسات؛ `
    + `دورها التوثيق والربط والتحقق من تطابق الرقم مع مصدره.</p>`;

  return [
    `<article lang="${escapeHtml(lang)}" dir="${dir}">`,
    `<h1>${escapeHtml(title)}</h1>`,
    intro,
    `<h2>أهم النتائج</h2><ul>${findings}</ul>`,
    `<h2>جدول الإحصائيات</h2>`,
    `<table><thead><tr><th>المؤشر</th><th>القيمة</th><th>النطاق الجغرافي</th>`
      + `<th>سنة النشر</th><th>حجم العينة</th><th>المصدر الأصلي</th></tr></thead>`
      + `<tbody>${rows}</tbody></table>`,
    evidenceNotes,
    methodology,
    related,
    `</article>`,
  ].filter(Boolean).join('\n');
}

function buildClaimProposals({ statistics, brief, sourcesById, evidenceByClaim }) {
  const proposals = [];
  statistics.forEach((statistic, index) => {
    const source = sourcesById.get(statistic.source_id);
    proposals.push(claimFromStatistic({
      statistic, citationNo: index + 1, publisher: source?.publisher || null,
    }));
  });
  (brief.required_claims || []).forEach((entry, index) => {
    const evidence = entry.evidence_id ? evidenceByClaim.get(entry.evidence_id) || null : null;
    proposals.push(claimFromRequiredClaim({
      entry, index, evidence, providerMetric: entry.provider_metric || null,
    }));
  });
  return proposals;
}

export function createContentGenerationService({
  store, repos, config, now = () => new Date(), log, claimService,
  transaction = null, txService = null,
}) {
  const audit = log || (async () => {});

  async function generateFromBrief(briefId, options = {}) {
    // Whole generation is one tenant transaction: revision, approval
    // invalidation, article update, statistic links, SEO, claims and audits
    // commit or roll back together.
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).generateFromBrief(briefId, options));
    }
    const { actor, role = null } = options;
    await assertActorPermission(store, { actor, role, permission: 'article:generate_from_brief' });
    const brief = await store.get('research_content_briefs', briefId);
    if (!brief) throw err.notFound('content brief');
    if (brief.status !== 'approved' || !brief.reviewed_by || !brief.reviewed_at) {
      throw err.conflict(`content brief is ${brief.status}; only an approved brief can generate an article`);
    }
    const origin = siteOriginUrl(config.siteOrigin);
    const slug = slugFromCanonical(brief.proposed_canonical);
    const canonical = articleCanonical(origin.href, slug);
    if (canonical !== brief.proposed_canonical) {
      throw err.validation('brief proposed_canonical does not match the configured site origin');
    }
    const topic = await repos.topics.byId(brief.topic_id);
    if (!topic) throw err.notFound('topic');

    const statistics = (await repos.statistics.byTopic(brief.topic_id))
      .filter((s) => s.verification_status === 'APPROVED_FOR_PUBLICATION');
    if (!statistics.length) {
      throw err.conflict('no APPROVED_FOR_PUBLICATION statistics for this topic; article not generated');
    }
    const sourceRows = await repos.sources.list();
    const sourcesById = new Map(sourceRows.map((s) => [s.id, s]));

    const evidenceByClaim = new Map();
    for (const entry of brief.required_claims || []) {
      if (entry.evidence_id && !evidenceByClaim.has(entry.evidence_id)) {
        evidenceByClaim.set(entry.evidence_id, await repos.evidenceRecords.byEvidenceId(entry.evidence_id));
      }
    }
    const proposals = buildClaimProposals({
      statistics, brief, sourcesById, evidenceByClaim,
    });

    const approvedLinks = approvedInternalLinks(config);
    const productLinks = (brief.internal_link_candidates || [])
      .map((path) => approvedLinks.get(path)).filter(Boolean);

    const title = brief.title.trim().slice(0, 300);
    const description = (brief.meta_description
      || `${title}: إحصائيات موثقة بالمصادر الأصلية مع المنهجية وحجم العينة وسنة القياس.`).slice(0, 300);
    const contentHtml = renderFromBrief({
      brief, statistics, sourcesById, claims: proposals, productLinks,
      siteOrigin: origin.origin, brandName: config.brandName,
    });

    const existing = await repos.articles.bySlug(slug, brief.language);
    let article;
    let invalidatedCount = 0;
    if (existing) {
      if (existing.topic_id !== brief.topic_id) {
        throw err.conflict('article slug belongs to a different topic');
      }
      await repos.articles.addRevision(existing, 'regenerated from approved content brief', actor);
      const invalidations = await invalidateActiveApprovals(store, existing.id, {
        reason: 'article regenerated from an approved content brief; prior approval invalidated',
        actor, now,
      });
      if (invalidations.length) {
        invalidatedCount = invalidations.length;
        await audit('article', existing.id, 'editorial_approval_invalidated', actor, 'ok', {
          approval_ids: invalidations.map((r) => r.approval_id),
          reason: 'regenerated from approved content brief',
        });
      }
      // Optimistic concurrency on the article version: a concurrent
      // regeneration or publication that already advanced the row makes this
      // conditional update miss and the whole transaction roll back.
      const bumped = await repos.store.updateWhere('research_articles', [
        ['id', 'eq', existing.id],
        ['article_version', 'eq', existing.article_version],
      ], {
        brief_id: brief.id,
        title,
        description,
        content_html: contentHtml,
        language: brief.language,
        canonical_url: canonical,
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
        topic_id: brief.topic_id,
        brief_id: brief.id,
        title,
        slug,
        description,
        content_html: contentHtml,
        language: brief.language,
        canonical_url: canonical,
      });
    }

    for (let i = 0; i < statistics.length; i += 1) {
      await repos.articles.linkStatistic(article.id, statistics[i].id, i + 1);
    }
    const seo = buildSeo({
      siteOrigin: origin.origin,
      brandName: config.brandName,
      article,
      topic,
      statistics,
    });
    article = await repos.articles.update(article.id, { seo });

    const claims = await claimService.createForVersion({
      articleId: article.id,
      articleVersion: article.article_version,
      claims: proposals,
      actor,
      role,
    });
    const evidenceGaps = claims
      .filter((c) => c.verification_status !== 'APPROVED'
        && (c.evidence_class === 'MISSING' || c.evidence_class === 'MODEL_INFERENCE'
          || ['EVIDENCE_REQUIRED', 'NEEDS_REVIEW', 'DRAFT'].includes(c.verification_status)))
      .map((c) => ({
        claim_key: c.claim_key,
        claim_text: c.claim_text,
        verification_status: c.verification_status,
        evidence_class: c.evidence_class,
        reason: c.explanation || c.review_note || 'evidence or review required before publication',
      }));

    await audit('article', article.id, 'generate_from_brief', actor, 'ok', {
      brief_id: brief.id,
      article_version: article.article_version,
      statistics: statistics.length,
      claims: claims.length,
      evidence_gaps: evidenceGaps.length,
      invalidated_approvals: invalidatedCount,
    });
    return { article, brief, claims, evidence_gaps: evidenceGaps };
  }

  return { generateFromBrief };
}
