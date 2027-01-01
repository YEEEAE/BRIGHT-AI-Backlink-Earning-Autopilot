// Deterministic editorial validation (P08 §6). Critical failures block
// editorial approval; a score never hides a critical issue. Passing this
// validator is an internal editorial gate, not a guarantee of ranking,
// indexing or backlinks.
import { err } from '../core/errors.mjs';
import { normalizeDigits } from '../core/security.mjs';
import { stableStringify } from '../core/outbox.mjs';
import { articleCanonical, serializeJsonLd } from '../research/seo.mjs';
import { approvedInternalLinks, siteOriginUrl } from './briefs.mjs';
import { assertActorPermission } from './authority.mjs';
import {
  VALIDATION_VERSION, TARGET_PRODUCTS, SEARCH_INTENTS, CONTENT_FORMATS,
  computeArticleHashes, providerMetricProvenanceComplete, sha256Hex,
  MAX_CONTENT_CHARS,
} from './constants.mjs';

const FORBIDDEN_JSONLD_KEYS = ['aggregateRating', 'review', 'ratingValue', 'offers'];
const FORBIDDEN_TAGS = ['script', 'iframe', 'object', 'embed', 'form', 'base'];

function check(id, status, message, details = undefined) {
  return details === undefined ? { id, status, message } : { id, status, message, details };
}

export function visibleText(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function extractHeadings(html) {
  const headings = [];
  const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    headings.push({ level: Number(m[1]), text: visibleText(m[2]) });
  }
  return headings;
}

function extractAnchors(html) {
  const anchors = [];
  const tagRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const attrs = m[1];
    const hrefMatch = attrs.match(/\bhref\s*=\s*"([^"]*)"/i);
    const relMatch = attrs.match(/\brel\s*=\s*"([^"]*)"/i);
    anchors.push({
      href: hrefMatch ? hrefMatch[1] : '',
      rel: relMatch ? relMatch[1].toLowerCase() : '',
      text: visibleText(m[2]),
    });
  }
  return anchors;
}

function numbersIn(text) {
  const found = new Set();
  for (const token of normalizeDigits(text).match(/\d+(?:\.\d+)?/g) || []) found.add(token);
  return found;
}

function numbersInValue(value) {
  if (value === null || value === undefined) return [];
  const raw = String(value);
  const out = [raw];
  const numeric = Number(raw);
  if (Number.isFinite(numeric)) out.push(String(numeric));
  // Dates and compound strings such as "2026-01-15" expose individual numeric
  // tokens ("2026", "01", "15") that appear as visible text in tables.
  for (const token of normalizeDigits(raw).match(/\d+(?:\.\d+)?/g) || []) out.push(token);
  return out;
}

function numbersInAny(value, out) {
  if (value === null || value === undefined) return;
  if (typeof value === 'string' || typeof value === 'number') {
    for (const n of numbersInValue(value)) {
      if (out instanceof Set) out.add(n); else out.push(n);
    }
    return;
  }
  if (Array.isArray(value)) { for (const item of value) numbersInAny(item, out); return; }
  if (typeof value === 'object') { for (const item of Object.values(value)) numbersInAny(item, out); }
}

function containsKeyDeep(value, keys) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => containsKeyDeep(v, keys));
  return Object.entries(value).some(([k, v]) => keys.includes(k) || containsKeyDeep(v, keys));
}

function personAuthor(seo) {
  const jsonLd = seo?.json_ld;
  if (!Array.isArray(jsonLd)) return false;
  return jsonLd.some((node) => node?.author
    && typeof node.author === 'object'
    && !Array.isArray(node.author)
    && ['Person', 'IndividualPerson'].includes(node.author['@type']));
}

export function validateArticleContent({
  article, brief = null, claims = [], links = [], statisticsById = new Map(),
  sourcesById = new Map(), evidenceById = new Map(), otherArticles = [], config,
}) {
  const checks = [];
  const recommended = new Set();
  const missing = [];
  const claimIssues = [];
  const html = String(article.content_html || '');
  const text = visibleText(html);
  const hashes = computeArticleHashes(article, claims);
  const currentClaims = claims.filter((c) => c.article_version === article.article_version);

  // --- 1. brief completeness ------------------------------------------------
  {
    const problems = [];
    if (!brief) problems.push('article has no content brief');
    else {
      if (brief.status !== 'approved') problems.push(`brief status is ${brief.status}, not approved`);
      if (brief.id !== article.brief_id) problems.push('article brief_id does not match the loaded brief');
      if (brief.topic_id !== article.topic_id) problems.push('brief topic does not match article topic');
      for (const field of ['title', 'primary_subject', 'intended_audience', 'user_problem', 'language', 'proposed_canonical']) {
        if (!brief[field] || !String(brief[field]).trim()) problems.push(`brief.${field} is missing`);
      }
      if (!SEARCH_INTENTS.includes(brief.search_intent)) problems.push('brief search_intent is invalid');
      if (!CONTENT_FORMATS.includes(brief.content_format)) problems.push('brief content_format is invalid');
      if (!Array.isArray(brief.target_products)
        || brief.target_products.some((p) => !TARGET_PRODUCTS.includes(p))) {
        problems.push('brief target_products invalid');
      }
      if (brief.status === 'approved' && (!brief.reviewed_by || !brief.reviewed_at)) {
        problems.push('approved brief lacks reviewer identity or timestamp');
      }
      if (brief.language !== article.language) problems.push('brief language does not match article language');
    }
    checks.push(problems.length
      ? check('brief_completeness', 'fail', 'content brief is incomplete or not approved', { problems })
      : check('brief_completeness', 'pass', 'approved content brief is present and complete'));
    if (problems.length) recommended.add('complete and approve the content brief before editorial approval');
  }

  // --- 2. title and description --------------------------------------------
  {
    const problems = [];
    if (!article.title || !String(article.title).trim()) problems.push('title is empty');
    if (String(article.title || '').length > 300) problems.push('title exceeds 300 chars');
    if (!article.description || !String(article.description).trim()) problems.push('description is empty');
    if (String(article.description || '').length > 300) problems.push('description exceeds 300 chars');
    checks.push(problems.length
      ? check('title_and_description', 'fail', 'title or description is invalid', { problems })
      : check('title_and_description', 'pass', 'title and description are present and bounded'));
  }

  // --- 3. heading hierarchy -------------------------------------------------
  {
    const headings = extractHeadings(html);
    const problems = [];
    if (!headings.length) problems.push('no headings found');
    const h1 = headings.filter((h) => h.level === 1);
    if (h1.length !== 1) problems.push(`expected exactly one h1, found ${h1.length}`);
    if (headings.length && headings[0].level !== 1) problems.push('first heading must be h1');
    for (let i = 1; i < headings.length; i += 1) {
      if (headings[i].level > headings[i - 1].level + 1) {
        problems.push(`heading level skip: h${headings[i - 1].level} -> h${headings[i].level}`);
      }
    }
    if (headings.some((h) => !h.text)) problems.push('empty heading');
    checks.push(problems.length
      ? check('heading_hierarchy', 'fail', 'heading hierarchy is invalid', { problems })
      : check('heading_hierarchy', 'pass', 'heading hierarchy is a single h1 with ordered subheadings'));
  }

  // --- 4. claim map present -------------------------------------------------
  {
    const problems = [];
    if (!currentClaims.length) problems.push('no claims mapped for the current article version');
    const keys = currentClaims.map((c) => c.claim_key);
    if (new Set(keys).size !== keys.length) problems.push('duplicate claim keys');
    checks.push(problems.length
      ? check('claim_map_present', 'fail', 'claim map is missing or invalid', { problems })
      : check('claim_map_present', 'pass', `${currentClaims.length} claims are mapped for version ${article.article_version}`));
  }

  // --- 5. claim evidence integrity ------------------------------------------
  {
    const problems = [];
    for (const claim of currentClaims) {
      const issue = (msg, severity = 'critical') => {
        claimIssues.push({ claim_key: claim.claim_key, issue: msg, severity });
        if (severity === 'critical') problems.push(`${claim.claim_key}: ${msg}`);
      };
      if (claim.verification_status !== 'APPROVED' && claim.mandatory) {
        issue(`claim is ${claim.verification_status}, not APPROVED`);
        if (['EVIDENCE_REQUIRED', 'STALE'].includes(claim.verification_status)
          || claim.evidence_class === 'MISSING') {
          missing.push({
            claim_key: claim.claim_key,
            claim_text: claim.claim_text,
            status: claim.verification_status,
            evidence_class: claim.evidence_class,
            reason: claim.explanation || claim.review_note || 'evidence required before publication',
          });
        }
      }
      if (claim.verification_status === 'APPROVED') {
        if (!claim.reviewer || !claim.reviewed_at) issue('approved claim lacks reviewer identity or timestamp');
        if (['MISSING', 'MODEL_INFERENCE'].includes(claim.evidence_class)) {
          issue(`${claim.evidence_class} claim cannot be approved`);
        }
      }
      if (claim.claim_type === 'quantitative') {
        const stat = claim.statistic_id ? statisticsById.get(claim.statistic_id) : null;
        if (!stat) issue('quantitative claim statistic is missing');
        else {
          if (stat.verification_status !== 'APPROVED_FOR_PUBLICATION') {
            issue(`cited statistic is ${stat.verification_status}, not APPROVED_FOR_PUBLICATION`);
          }
          if (!['FACT_VERIFIED', 'PROVIDER_METRIC'].includes(claim.evidence_class)) {
            issue('quantitative claim requires FACT_VERIFIED or PROVIDER_METRIC evidence');
          }
          if (claim.source_url !== stat.source_url) {
            issue('claim source_url does not preserve the original statistic source');
          }
        }
        if (claim.evidence_class === 'PROVIDER_METRIC' && !providerMetricProvenanceComplete(claim.provenance)) {
          issue('provider metric provenance is incomplete');
        }
      } else if (claim.evidence_class === 'FACT_VERIFIED') {
        if (!claim.evidence_id) issue('FACT_VERIFIED qualitative claim has no evidence reference');
        else {
          const record = evidenceById.get(claim.evidence_id);
          if (!record) issue('referenced evidence record does not exist');
          else if (record.evidence_class !== 'FACT_VERIFIED'
            || !['pass', 'partial'].includes(record.verification_result)) {
            issue('referenced evidence record is not verified');
          }
        }
        if (!claim.evidence_excerpt) issue('qualitative claim lacks exact evidence excerpt');
        if (!claim.source_url) issue('qualitative claim lacks source URL');
      } else if (claim.evidence_class === 'PROVIDER_METRIC') {
        if (!providerMetricProvenanceComplete(claim.provenance)) issue('provider metric provenance is incomplete');
        if (!claim.evidence_excerpt) issue('provider metric claim lacks exact evidence excerpt');
        if (!claim.source_url) issue('provider metric claim lacks source URL');
      } else if (claim.evidence_class === 'OPERATOR_ESTIMATE') {
        const explained = (claim.explanation || '').trim() || (claim.review_note || '').trim();
        if (!explained) issue('operator estimate requires an explicit explanation');
      }
    }
    checks.push(problems.length
      ? check('claim_evidence_integrity', 'fail', 'claim evidence rules are not satisfied', { problems })
      : check('claim_evidence_integrity', 'pass', 'every mandatory claim is approved with valid evidence'));
    if (problems.length) recommended.add('resolve claim evidence requirements and approve each mandatory claim');
  }

  // --- 6. numeric claim coverage --------------------------------------------
  {
    const problems = [];
    const linkedIds = new Set(links.map((l) => l.statistic_id));
    const quantitativeByStat = new Map();
    for (const claim of currentClaims.filter((c) => c.claim_type === 'quantitative')) {
      if (!claim.statistic_id) problems.push(`claim ${claim.claim_key} has no statistic`);
      else {
        if (!linkedIds.has(claim.statistic_id)) {
          problems.push(`claim ${claim.claim_key} references a statistic not linked to the article`);
        }
        if (!quantitativeByStat.has(claim.statistic_id)) quantitativeByStat.set(claim.statistic_id, []);
        quantitativeByStat.get(claim.statistic_id).push(claim);
      }
    }
    for (const link of links) {
      if (!quantitativeByStat.has(link.statistic_id)) {
        problems.push(`statistic ${link.statistic_id} has no quantitative claim`);
      }
    }
    const allowedNumbers = new Set();
    const addNumbers = (value) => { for (const n of numbersInValue(value)) allowedNumbers.add(n); };
    addNumbers(article.title);
    for (const field of ['title', 'primary_subject', 'intended_audience', 'user_problem', 'meta_description',
      'primary_keyword', 'geographic_scope']) {
      addNumbers(brief?.[field]);
    }
    for (const claim of currentClaims) {
      for (const field of ['claim_text', 'evidence_excerpt', 'explanation', 'review_note', 'evidence_id', 'claim_key']) {
        addNumbers(claim[field]);
      }
      numbersInAny(claim.provenance, allowedNumbers);
    }
    for (const link of links) {
      const stat = statisticsById.get(link.statistic_id);
      if (!stat) continue;
      for (const field of ['metric_value', 'sample_size', 'publication_date', 'observation_start', 'observation_end',
        'metric_name', 'population', 'geography', 'methodology', 'source_excerpt']) {
        addNumbers(stat[field]);
      }
    }
    for (const source of sourcesById.values()) {
      addNumbers(source?.publisher);
      addNumbers(source?.title);
    }
    for (const entry of Array.isArray(config?.internalLinks) ? config.internalLinks : []) {
      addNumbers(entry?.label);
    }
    const body = normalizeDigits(text).replace(/\[\d+\]/g, ' ');
    const unsupported = [...numbersIn(body)].filter((n) => !allowedNumbers.has(n));
    if (unsupported.length) {
      problems.push(`unsupported numeric value(s) not traceable to approved statistics: ${unsupported.join(', ')}`);
    }
    checks.push(problems.length
      ? check('numeric_claim_coverage', 'fail', 'numeric statements are not fully traceable to approved statistics', { problems })
      : check('numeric_claim_coverage', 'pass', 'every numeric statement maps to an approved statistic claim'));
    if (problems.length) recommended.add('attach every quantitative statement to an approved statistic claim');
  }

  // --- 7. citation integrity ------------------------------------------------
  {
    const problems = [];
    const warnings = [];
    const sorted = [...links].sort((a, b) => a.citation_no - b.citation_no);
    for (let i = 0; i < sorted.length; i += 1) {
      if (sorted[i].citation_no !== i + 1) problems.push('citation numbers are not contiguous from 1');
    }
    const seenPairs = new Map();
    for (const link of links) {
      const stat = statisticsById.get(link.statistic_id);
      if (!stat) { problems.push(`linked statistic ${link.statistic_id} is missing`); continue; }
      if (!/^https:\/\//.test(stat.source_url || '')) problems.push(`statistic ${stat.id} source_url is not https`);
      const source = sourcesById.get(stat.source_id);
      if (!source) problems.push(`statistic ${stat.id} source is missing`);
      else if (source.source_url !== stat.source_url) problems.push(`statistic ${stat.id} source_url does not match source record`);
      const key = `${stat.metric_name}|${stat.metric_value}|${stat.source_url}`;
      if (seenPairs.has(key)) warnings.push(`duplicate statistic citation ${seenPairs.get(key)} and [${link.citation_no}]`);
      seenPairs.set(key, `[${link.citation_no}]`);
    }
    const markers = [...normalizeDigits(text).matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
    for (const marker of markers) {
      if (!links.some((l) => l.citation_no === marker)) {
        problems.push(`citation marker [${marker}] does not resolve to a linked statistic`);
      }
    }
    for (const link of links) {
      if (!markers.includes(link.citation_no)) {
        problems.push(`citation [${link.citation_no}] is linked but never referenced in content`);
      }
    }
    for (const claim of currentClaims.filter((c) => c.claim_type === 'quantitative')) {
      const link = links.find((l) => l.statistic_id === claim.statistic_id);
      if (link && claim.citation_no !== null && claim.citation_no !== link.citation_no) {
        problems.push(`claim ${claim.claim_key} citation_no does not match article link citation`);
      }
    }
    if (problems.length) {
      checks.push(check('citation_integrity', 'fail', 'citation integrity check failed', { problems }));
    } else if (warnings.length) {
      checks.push(check('citation_integrity', 'warning', 'citation integrity passed with source duplication', { warnings }));
    } else {
      checks.push(check('citation_integrity', 'pass', 'all citations resolve to real sources'));
    }
  }

  // --- 8. citation numbering consistency (methodology vs original numbers) --
  {
    const problems = [];
    const methodologyMarkers = new Set();
    const liRe = /<li>\s*\[(\d+)\]/gi;
    let m;
    while ((m = liRe.exec(html)) !== null) methodologyMarkers.add(Number(m[1]));
    for (const marker of methodologyMarkers) {
      const link = links.find((l) => l.citation_no === marker);
      if (!link) { problems.push(`methodology marker [${marker}] has no linked statistic`); continue; }
      const stat = statisticsById.get(link.statistic_id);
      if (!stat || !stat.methodology) {
        problems.push(`methodology marker [${marker}] points to a statistic without methodology`);
      }
    }
    for (const link of links) {
      const stat = statisticsById.get(link.statistic_id);
      if (stat?.methodology && !methodologyMarkers.has(link.citation_no)) {
        problems.push(`statistic with methodology [${link.citation_no}] is missing from the methodology list`);
      }
    }
    checks.push(problems.length
      ? check('citation_numbering_consistency', 'fail', 'methodology citation numbering does not match original citations', { problems })
      : check('citation_numbering_consistency', 'pass', 'methodology references preserve original citation numbers'));
  }

  // --- 9. methodology and limitations --------------------------------------
  {
    const problems = [];
    const warnings = [];
    const headings = extractHeadings(html).map((h) => h.text).join(' | ');
    const hasMethodologyHeading = /المنهجية|methodology/i.test(headings);
    const hasLimitations = /تختلف تعريفات|limits|limitations|القيود|قيود/i.test(text);
    if (!hasMethodologyHeading) problems.push('methodology section heading is missing');
    if (!hasLimitations) problems.push('limitations statement is missing');
    if (links.length && !links.some((l) => statisticsById.get(l.statistic_id)?.methodology)) {
      warnings.push('no cited statistic carries methodology context');
    }
    if (problems.length) checks.push(check('methodology_and_limitations', 'fail', 'methodology or limitations are missing', { problems }));
    else if (warnings.length) checks.push(check('methodology_and_limitations', 'warning', 'methodology present but some context is missing', { warnings }));
    else checks.push(check('methodology_and_limitations', 'pass', 'methodology and limitations are documented'));
  }

  // --- 10. source context ---------------------------------------------------
  {
    const problems = [];
    const warnings = [];
    for (const link of links) {
      const stat = statisticsById.get(link.statistic_id);
      if (!stat) continue;
      const source = sourcesById.get(stat.source_id);
      if (!source) problems.push(`statistic ${stat.id} has no source record`);
      if (!stat.source_excerpt || !String(stat.source_excerpt).trim()) {
        problems.push(`statistic ${stat.id} has no source excerpt`);
      }
      const context = [stat.metric_definition, stat.methodology, stat.population, stat.geography]
        .filter((v) => typeof v === 'string' && v.trim());
      if (!context.length) warnings.push(`statistic ${stat.id} lacks measurement context`);
      if (stat.sample_size === null || stat.sample_size === undefined) {
        warnings.push(`statistic ${stat.id} has no sample size`);
      }
    }
    if (problems.length) checks.push(check('source_context', 'fail', 'cited source context is incomplete', { problems }));
    else if (warnings.length) checks.push(check('source_context', 'warning', 'source context has gaps to review', { warnings }));
    else checks.push(check('source_context', 'pass', 'every cited statistic preserves source and measurement context'));
  }

  // --- 11. canonical consistency -------------------------------------------
  {
    const problems = [];
    let canonicalExpected = null;
    try {
      const origin = siteOriginUrl(config.siteOrigin);
      canonicalExpected = articleCanonical(origin.href, article.slug);
      const canonical = new URL(article.canonical_url);
      if (canonical.origin !== origin.origin) problems.push('canonical_url is not on the configured site origin');
      if (canonical.protocol !== 'https:') problems.push('canonical_url must be https');
      if (article.canonical_url !== canonicalExpected) problems.push('canonical_url does not match the approved article path');
    } catch {
      problems.push('canonical_url is not a valid https URL');
    }
    const seo = article.seo || {};
    if (seo.canonical !== article.canonical_url) problems.push('seo.canonical does not match article canonical_url');
    if (seo.open_graph?.['og:url'] && seo.open_graph['og:url'] !== article.canonical_url) {
      problems.push('og:url does not match article canonical_url');
    }
    const articleNode = (seo.json_ld || []).find((n) => n?.['@type'] === 'Article');
    if (articleNode?.mainEntityOfPage && articleNode.mainEntityOfPage !== article.canonical_url) {
      problems.push('JSON-LD mainEntityOfPage does not match canonical');
    }
    const breadcrumb = (seo.json_ld || []).find((n) => n?.['@type'] === 'BreadcrumbList');
    const lastCrumb = breadcrumb?.itemListElement?.at(-1);
    if (lastCrumb?.item && lastCrumb.item !== article.canonical_url) {
      problems.push('BreadcrumbList final item does not match canonical');
    }
    for (const other of otherArticles) {
      if (other.id === article.id) continue;
      if (other.canonical_url === article.canonical_url) problems.push('duplicate canonical URL within tenant');
    }
    checks.push(problems.length
      ? check('canonical_consistency', 'fail', 'canonical URL consistency check failed', { problems })
      : check('canonical_consistency', 'pass', 'canonical URL is stable and consistent across metadata'));
  }

  // --- 12. internal links ---------------------------------------------------
  {
    const problems = [];
    const warnings = [];
    const approved = approvedInternalLinks(config);
    let origin = null;
    try { origin = siteOriginUrl(config.siteOrigin); } catch { /* handled by canonical check */ }
    const anchors = extractAnchors(html);
    const haystack = `${article.title} ${brief?.title || ''} ${links.map((l) => statisticsById.get(l.statistic_id)?.metric_name || '').join(' ')}`.toLowerCase();
    for (const anchor of anchors) {
      const href = String(anchor.href || '').trim();
      if (!href) { problems.push('anchor with empty href'); continue; }
      if (/^(javascript|data|vbscript):/i.test(href)) { problems.push(`unsafe link protocol: ${href.slice(0, 40)}`); continue; }
      if (href.startsWith('/')) {
        if (href.startsWith('//') || href.includes('..')) { problems.push(`unsafe internal path: ${href}`); continue; }
        if (!approved.has(href)) problems.push(`internal link is not an approved configured path: ${href}`);
        else {
          const entry = approved.get(href);
          if (entry.keywords.length && !entry.keywords.some((k) => haystack.includes(k))) {
            warnings.push(`internal link ${href} may not be topically relevant`);
          }
        }
        continue;
      }
      if (/^https?:\/\//i.test(href)) {
        let parsed;
        try { parsed = new URL(href); } catch { problems.push(`invalid link URL: ${href.slice(0, 60)}`); continue; }
        if (parsed.protocol !== 'https:') problems.push(`non-https link: ${href.slice(0, 60)}`);
        if (origin && parsed.origin === origin.origin) {
          if (!approved.has(parsed.pathname)) problems.push(`internal link path is not approved: ${parsed.pathname}`);
        } else if (!anchor.rel.split(/\s+/).includes('noopener')) {
          problems.push(`external link lacks rel=noopener: ${parsed.hostname}`);
        }
      } else if (!href.startsWith('#')) {
        problems.push(`unrecognized link form: ${href.slice(0, 60)}`);
      }
    }
    if (Array.isArray(brief?.internal_link_candidates)) {
      for (const candidate of brief.internal_link_candidates) {
        if (!anchors.some((a) => a.href === candidate || a.href.endsWith(candidate))) {
          warnings.push(`brief internal link candidate not used: ${candidate}`);
        }
      }
    }
    if (problems.length) checks.push(check('internal_link_relevance', 'fail', 'internal or outbound link policy failed', { problems }));
    else if (warnings.length) checks.push(check('internal_link_relevance', 'warning', 'links are safe with relevance gaps', { warnings }));
    else checks.push(check('internal_link_relevance', 'pass', 'internal and outbound links are approved and safe'));
  }

  // --- 13. language consistency --------------------------------------------
  {
    const problems = [];
    const warnings = [];
    const tag = html.match(/<(?:article|html)\b[^>]*lang\s*=\s*"([^"]+)"/i);
    if (!tag) problems.push('missing lang attribute');
    else if (tag[1] !== article.language) problems.push(`lang attribute ${tag[1]} does not match article language ${article.language}`);
    const dir = html.match(/<(?:article|html)\b[^>]*dir\s*=\s*"([^"]+)"/i);
    if (!dir) problems.push('missing dir attribute');
    else {
      const expected = String(article.language).startsWith('ar') ? 'rtl' : 'ltr';
      if (dir[1] !== expected) problems.push(`dir attribute ${dir[1]} does not match language direction ${expected}`);
    }
    if (String(article.language).startsWith('ar')) {
      const arabic = (text.match(/[\u0600-\u06FF]/g) || []).length;
      const latin = (text.match(/[A-Za-z]/g) || []).length;
      const total = arabic + latin;
      if (total > 0 && arabic / total < 0.2) {
        warnings.push('Arabic language article has very little Arabic text');
      }
    }
    if (problems.length) checks.push(check('language_consistency', 'fail', 'language metadata is inconsistent', { problems }));
    else if (warnings.length) checks.push(check('language_consistency', 'warning', 'language metadata passed with a warning', { warnings }));
    else checks.push(check('language_consistency', 'pass', 'language and direction metadata are consistent'));
  }

  // --- 14. duplicate content signals ---------------------------------------
  {
    const problems = [];
    const warnings = [];
    const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
    const myHash = sha256Hex(normalized);
    const myTokens = new Set(normalized.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3));
    for (const other of otherArticles) {
      if (other.id === article.id) continue;
      const otherText = visibleText(other.content_html).toLowerCase().replace(/\s+/g, ' ').trim();
      if (!otherText) continue;
      if (sha256Hex(otherText) === myHash) {
        problems.push(`content is identical to article ${other.id}`);
        continue;
      }
      const otherTokens = new Set(otherText.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3));
      if (myTokens.size < 20 || otherTokens.size < 20) continue;
      let inter = 0;
      for (const t of myTokens) if (otherTokens.has(t)) inter += 1;
      const union = myTokens.size + otherTokens.size - inter;
      const similarity = inter / union;
      if (similarity >= 0.9) problems.push(`content is near-duplicate of article ${other.id} (${similarity.toFixed(2)})`);
      else if (similarity >= 0.75) warnings.push(`content overlap with article ${other.id} (${similarity.toFixed(2)})`);
    }
    if (problems.length) checks.push(check('duplicate_content', 'fail', 'duplicate content detected within the tenant', { problems }));
    else if (warnings.length) checks.push(check('duplicate_content', 'warning', 'possible content overlap detected', { warnings }));
    else checks.push(check('duplicate_content', 'pass', 'no duplicate content signals found in the tenant'));
  }

  // --- 15. JSON-LD validity -------------------------------------------------
  {
    const problems = [];
    const seo = article.seo || {};
    const jsonLd = seo.json_ld;
    if (!Array.isArray(jsonLd) || !jsonLd.length) {
      problems.push('json_ld is missing');
    } else {
      const types = jsonLd.map((n) => n?.['@type']);
      if (!types.includes('Article')) problems.push('Article JSON-LD is missing');
      if (!types.includes('BreadcrumbList')) problems.push('BreadcrumbList JSON-LD is missing');
      if (links.length && !types.includes('Dataset')) problems.push('Dataset JSON-LD is missing for statistics');
      for (const node of jsonLd) {
        if (node?.['@context'] !== 'https://schema.org') problems.push('JSON-LD @context must be https://schema.org');
        if (containsKeyDeep(node, FORBIDDEN_JSONLD_KEYS)) {
          problems.push('JSON-LD contains fabricated rating/review/offer fields');
        }
      }
      let serialized;
      try { serialized = serializeJsonLd(jsonLd); } catch { problems.push('json_ld is not JSON-serializable'); }
      if (serialized) {
        if (serialized.includes('</script') || serialized.includes('<')) {
          problems.push('JSON-LD serialization is not safe for script embedding');
        }
        try { JSON.parse(serialized); } catch { problems.push('serialized JSON-LD is not valid JSON'); }
      }
      const dataset = jsonLd.find((n) => n?.['@type'] === 'Dataset');
      if (dataset) {
        const vm = dataset.variableMeasured;
        if (!Array.isArray(vm)) problems.push('Dataset variableMeasured must be an array');
        else if (links.length && !vm.length) problems.push('Dataset has no measurements for cited statistics');
        else {
          const expected = links.map((l) => ({
            name: statisticsById.get(l.statistic_id)?.metric_name,
            value: statisticsById.get(l.statistic_id)?.metric_value,
            unit: statisticsById.get(l.statistic_id)?.metric_unit,
          }));
          for (const measurement of vm) {
            const match = expected.some((e) => e.name === measurement.name
              && String(e.value) === String(measurement.value)
              && e.unit === measurement.unitText);
            if (!match) problems.push('Dataset contains a measurement not backed by an approved statistic');
          }
          if (vm.length > expected.length) problems.push('Dataset contains duplicate or extra measurements');
        }
      }
      if (personAuthor(seo)) problems.push('JSON-LD invents personal authorship');
    }
    checks.push(problems.length
      ? check('json_ld_validity', 'fail', 'JSON-LD structure or serialization is invalid', { problems })
      : check('json_ld_validity', 'pass', 'JSON-LD is valid, safe and backed by approved statistics'));
  }

  // --- 16. SEO metadata -----------------------------------------------------
  {
    const problems = [];
    const seo = article.seo || {};
    if (!seo.title) problems.push('seo.title is missing');
    if (!seo.description) problems.push('seo.description is missing');
    if (String(seo.description || '').length > 300) problems.push('seo.description exceeds 300 chars');
    if (!seo.open_graph || typeof seo.open_graph !== 'object') problems.push('open_graph metadata is missing');
    else {
      for (const field of ['og:type', 'og:title', 'og:description', 'og:url']) {
        if (!seo.open_graph[field]) problems.push(`open_graph.${field} is missing`);
      }
      if (seo.open_graph['og:type'] !== 'article') problems.push('og:type must be article');
    }
    if (!seo.twitter || !seo.twitter['twitter:card'] || !seo.twitter['twitter:title']) {
      problems.push('twitter metadata is missing');
    }
    if (!article.published_at) {
      const articleNode = (seo.json_ld || []).find((n) => n?.['@type'] === 'Article');
      if (articleNode?.datePublished) problems.push('unpublished article invents datePublished');
      if (seo.open_graph?.['article:published_time']) problems.push('unpublished article has article:published_time');
    }
    if (personAuthor(seo)) problems.push('seo invents personal authorship');
    checks.push(problems.length
      ? check('seo_metadata', 'fail', 'SEO metadata is incomplete or contradictory', { problems })
      : check('seo_metadata', 'pass', 'SEO metadata is complete and does not invent facts'));
  }

  // --- 17. HTML safety ------------------------------------------------------
  {
    const problems = [];
    if (typeof html !== 'string' || !html.trim()) problems.push('content_html is empty');
    for (const tag of FORBIDDEN_TAGS) {
      if (new RegExp(`<\\s*${tag}\\b`, 'i').test(html)) problems.push(`forbidden tag <${tag}>`);
    }
    if (/<[^>]*\son[a-z]+\s*=/i.test(html)) problems.push('event handler attribute found');
    if (/\b(?:href|src|action)\s*=\s*"\s*(?:javascript|data|vbscript):/i.test(html)) {
      problems.push('unsafe URL protocol found in HTML attribute');
    }
    if (/\bstyle\s*=\s*"[^"]*expression\s*\(/i.test(html)) problems.push('unsafe inline style expression');
    // Raw unescaped angle-bracket text inside visible content would have been
    // escaped by generation; suspicious sequences are still rejected above.
    checks.push(problems.length
      ? check('html_safety', 'fail', 'unsafe HTML detected in article content', { problems })
      : check('html_safety', 'pass', 'article HTML passes the safety checks'));
  }

  // --- 18. content size -----------------------------------------------------
  {
    const problems = [];
    const warnings = [];
    if (html.length > MAX_CONTENT_CHARS) problems.push(`content_html exceeds ${MAX_CONTENT_CHARS} chars`);
    if (text.length < 200) warnings.push('article body is very short');
    if (problems.length) checks.push(check('content_size', 'fail', 'content size limit exceeded', { problems }));
    else if (warnings.length) checks.push(check('content_size', 'warning', 'content is unusually short', { warnings }));
    else checks.push(check('content_size', 'pass', 'content size is within bounds'));
  }

  const failed = checks.filter((c) => c.status === 'fail');
  const warnings = checks.filter((c) => c.status === 'warning');
  const passed = checks.filter((c) => c.status === 'pass');
  if (failed.length) {
    recommended.add('fix every failed critical check before submitting for editorial approval');
  }

  const report = {
    validation_version: VALIDATION_VERSION,
    article_id: article.id,
    article_version: article.article_version,
    decision: failed.length ? 'fail' : 'pass',
    critical_failure_count: failed.length,
    warning_count: warnings.length,
    checks,
    passed_checks: passed.map((c) => c.id),
    failed_checks: failed.map((c) => ({ id: c.id, message: c.message, details: c.details || null })),
    warnings: warnings.map((c) => ({ id: c.id, message: c.message, details: c.details || null })),
    missing_evidence: missing,
    claim_issues: claimIssues,
    recommended_actions: [...recommended],
    ...hashes,
    validated_at: new Date().toISOString(),
  };
  report.report_hash = sha256Hex(stableStringify({ ...report, report_hash: undefined }));
  return report;
}

export function createValidationService({
  store, repos, config, now = () => new Date(), log, transaction = null, txService = null,
}) {
  const audit = log || (async () => {});

  async function gather(articleId) {
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    const brief = article.brief_id ? await store.get('research_content_briefs', article.brief_id) : null;
    const claims = await store.select('research_article_claims', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', article.article_version]],
      orderBy: [['claim_key', 'asc']],
    });
    const links = await repos.articles.statisticsOf(articleId);
    const statisticsById = new Map();
    const sourcesById = new Map();
    for (const link of links) {
      const stat = await repos.statistics.byId(link.statistic_id);
      if (stat) {
        statisticsById.set(stat.id, stat);
        if (!sourcesById.has(stat.source_id)) {
          const source = await repos.sources.byId(stat.source_id);
          if (source) sourcesById.set(source.id, source);
        }
      }
    }
    const evidenceById = new Map();
    for (const claim of claims) {
      if (claim.evidence_id && !evidenceById.has(claim.evidence_id)) {
        const record = await repos.evidenceRecords.byEvidenceId(claim.evidence_id);
        if (record) evidenceById.set(claim.evidence_id, record);
      }
    }
    const otherArticles = await repos.articles.list();
    return {
      article, brief, claims, links, statisticsById, sourcesById, evidenceById, otherArticles,
    };
  }

  async function validate(articleId, options = {}) {
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).validate(articleId, options));
    }
    const { actor, role = null } = options;
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    await assertActorPermission(store, { actor, role, permission: 'editorial:validate' });
    const data = await gather(articleId);
    const report = validateArticleContent({ ...data, config });
    const createdAt = now().toISOString();
    const run = await store.insert('research_editorial_validation_runs', {
      article_id: articleId,
      article_version: data.article.article_version,
      content_sha256: report.content_sha256,
      seo_sha256: report.seo_sha256,
      claim_map_hash: report.claim_map_hash,
      snapshot_sha256: report.snapshot_sha256,
      validation_version: report.validation_version,
      decision: report.decision,
      critical_failures: report.critical_failure_count,
      warnings: report.warning_count,
      report,
      report_hash: report.report_hash,
      created_by: actor,
      created_at: createdAt,
      updated_at: createdAt,
    });
    await audit('article', articleId, 'editorial_validate', actor, report.decision, {
      validation_run_id: run.id,
      article_version: data.article.article_version,
      content_sha256: report.content_sha256,
      snapshot_sha256: report.snapshot_sha256,
      critical_failures: report.critical_failure_count,
      warnings: report.warning_count,
    });
    return run;
  }

  async function latest(articleId, { version = null } = {}) {
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    const targetVersion = version ?? article.article_version;
    const rows = await store.select('research_editorial_validation_runs', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', targetVersion]],
      orderBy: [['created_at', 'desc'], ['id', 'desc']], limit: 1,
    });
    return rows[0] || null;
  }

  async function history(articleId, { page = 1, per_page = 20 } = {}) {
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    const size = Math.min(100, Math.max(1, Number(per_page) || 20));
    const currentPage = Math.max(1, Number(page) || 1);
    const total = await store.count('research_editorial_validation_runs', { where: [['article_id', 'eq', articleId]] });
    const rows = await store.select('research_editorial_validation_runs', {
      where: [['article_id', 'eq', articleId]],
      orderBy: [['created_at', 'desc'], ['id', 'desc']],
      limit: size, offset: (currentPage - 1) * size,
    });
    return { data: rows, pagination: { page: currentPage, per_page: size, total } };
  }

  return { validate, latest, history, gather };
}
