// Fact verification (spec §6): source -> number -> context layers, all
// deterministic against the original source text. AI review may assist but
// never substitutes for evidence. Approval is a separate human act.
import { assertTransition } from '../core/schema.mjs';
import { normalizeDigits } from '../core/security.mjs';
import { numberAppearsInText } from './extraction.mjs';
import { assessReliability } from './reliability.mjs';
import { err } from '../core/errors.mjs';

export const VERIFIER_VERSION = 'deterministic-verifier/1.0.0';

const UNIT_HINTS = {
  '%': ['%', 'percent', 'بالمئة', 'في المئة'],
  'sar': ['sar', 'ريال', 'ر.س'],
  'usd': ['usd', '$', 'دولار'],
};

function contextWindow(text, value, radius = 160) {
  const normalized = normalizeDigits(text);
  const idx = normalized.indexOf(String(value));
  if (idx === -1) return '';
  return normalized.slice(Math.max(0, idx - radius), idx + radius).toLowerCase();
}

export function createVerificationService({ repos, fetcher }) {
  async function transition(statistic, to, actor, reason, patch = {}) {
    assertTransition(statistic.verification_status, to);
    await repos.statistics.addRevision(statistic, reason, actor);
    const updated = await repos.statistics.update(statistic.id, { verification_status: to, ...patch });
    await repos.log('statistic', statistic.id, `transition:${to}`, actor, 'ok', { reason });
    return updated;
  }

  async function verifyStatistic(statisticId, { actor, sourceText = null }) {
    let statistic = await repos.statistics.byId(statisticId);
    if (!statistic) throw err.notFound('statistic');
    const source = await repos.sources.byId(statistic.source_id);
    if (!source) throw err.validation('statistic source is missing');
    if (['DISCOVERED', 'EXTRACTED', 'STALE', 'SOURCE_UNAVAILABLE', 'NEEDS_HUMAN_REVIEW']
      .includes(statistic.verification_status)) {
      statistic = await transition(statistic, 'PENDING_VERIFICATION', actor, 'verification started');
    }
    if (statistic.verification_status !== 'PENDING_VERIFICATION') {
      throw err.conflict(`statistic in ${statistic.verification_status} cannot be verified`);
    }

    // Layer 1: source verification — open the original page.
    let text = sourceText;
    if (text === null) {
      const fetched = await fetcher.fetchText(source.source_url, {
        allowedDomains: await repos.registry.enabledDomains(),
      });
      if (!fetched.ok) {
        await repos.evidence.add({
          statistic_id: statistic.id, source_id: source.id, evidence_type: 'source_fetch',
          evidence_reference: source.source_url, extracted_value: String(statistic.metric_value),
          verified_value: null, verification_result: 'fail', verifier_version: VERIFIER_VERSION,
          reviewer_notes: `source returned HTTP ${fetched.status}`,
        });
        await repos.sources.update(source.id, { verification_status: 'unavailable', last_checked_at: new Date().toISOString() });
        return { statistic: await transition(statistic, 'SOURCE_UNAVAILABLE', actor, 'source unavailable'),
          report: { source: 'unavailable' } };
      }
      const finalHost = new URL(fetched.finalUrl).hostname;
      if (finalHost !== source.domain && !finalHost.endsWith(`.${source.domain}`)) {
        await repos.evidence.add({
          statistic_id: statistic.id, source_id: source.id, evidence_type: 'source_fetch',
          evidence_reference: fetched.finalUrl, extracted_value: String(statistic.metric_value),
          verified_value: null, verification_result: 'fail', verifier_version: VERIFIER_VERSION,
          reviewer_notes: `redirected to unexpected host ${finalHost}`,
        });
        return { statistic: await transition(statistic, 'NEEDS_HUMAN_REVIEW', actor, 'unexpected redirect host'),
          report: { source: 'unexpected_redirect' } };
      }
      text = fetched.text;
      await repos.sources.update(source.id, { verification_status: 'verified', last_checked_at: new Date().toISOString() });
    }
    await repos.evidence.add({
      statistic_id: statistic.id, source_id: source.id, evidence_type: 'source_fetch',
      evidence_reference: source.source_url, extracted_value: String(statistic.metric_value),
      verified_value: String(statistic.metric_value), verification_result: 'pass',
      verifier_version: VERIFIER_VERSION,
    });

    // Layer 2: number verification — value AND unit meaning in context.
    const numberPresent = numberAppearsInText(statistic.metric_value, text);
    const window = contextWindow(text, statistic.metric_value);
    const hints = UNIT_HINTS[statistic.metric_unit.toLowerCase()] || [statistic.metric_unit.toLowerCase()];
    const unitPresent = hints.some((h) => window.includes(normalizeDigits(h).toLowerCase()));
    await repos.evidence.add({
      statistic_id: statistic.id, source_id: source.id, evidence_type: 'number_match',
      evidence_reference: statistic.source_excerpt.slice(0, 300),
      extracted_value: `${statistic.metric_value} ${statistic.metric_unit}`,
      verified_value: numberPresent ? `${statistic.metric_value} ${statistic.metric_unit}` : null,
      verification_result: numberPresent && unitPresent ? 'pass' : numberPresent ? 'partial' : 'fail',
      verifier_version: VERIFIER_VERSION,
      reviewer_notes: !numberPresent ? 'value not found in source text'
        : !unitPresent ? 'value found but unit context unclear' : null,
    });
    if (!numberPresent) {
      return { statistic: await transition(statistic, 'REJECTED', actor, 'value not found in source',
        { rejection_reason: 'القيمة غير موجودة في نص المصدر الأصلي' }),
        report: { source: 'ok', number: 'fail' } };
    }

    // Layer 3: context verification — population/geography/sample/methodology.
    const contextFields = ['population', 'geography', 'sample_size', 'methodology'];
    const present = contextFields.filter((f) => statistic[f] !== null && statistic[f] !== undefined && statistic[f] !== '');
    const excerptInSource = normalizeDigits(text).includes(normalizeDigits(statistic.source_excerpt).slice(0, 80));
    await repos.evidence.add({
      statistic_id: statistic.id, source_id: source.id, evidence_type: 'context_match',
      evidence_reference: statistic.source_excerpt.slice(0, 300),
      extracted_value: present.join(',') || 'none',
      verified_value: excerptInSource ? 'excerpt_in_source' : null,
      verification_result: excerptInSource && present.length >= 2 ? 'pass' : 'partial',
      verifier_version: VERIFIER_VERSION,
      reviewer_notes: `context fields present: ${present.join(', ') || 'none'}; excerpt in source: ${excerptInSource}`,
    });

    const reliability = assessReliability(await repos.sources.byId(source.id),
      { statistics: await repos.statistics.bySource(source.id) });
    await repos.sources.update(source.id, {
      reliability_level: reliability.level, reliability_factors: reliability.factors,
    });

    if (unitPresent && excerptInSource && present.length >= 2) {
      const verified = await transition(statistic, 'VERIFIED', actor, 'all deterministic layers passed',
        { confidence_level: reliability.level === 'unassessed' ? 'medium' : reliability.level });
      return { statistic: verified, report: { source: 'ok', number: 'pass', context: 'pass', reliability } };
    }
    const review = await transition(statistic, 'NEEDS_HUMAN_REVIEW', actor,
      'deterministic layers partial; human review required');
    return { statistic: review, report: { source: 'ok', number: unitPresent ? 'pass' : 'partial',
      context: 'partial', reliability } };
  }

  // Human approval: VERIFIED -> APPROVED_FOR_PUBLICATION, authorized actor only
  // (route layer enforces reviewer permission; actor identity is recorded).
  async function approveStatistic(statisticId, { actor }) {
    const statistic = await repos.statistics.byId(statisticId);
    if (!statistic) throw err.notFound('statistic');
    if (!actor) throw err.unauthorized('approver identity is required');
    return transition(statistic, 'APPROVED_FOR_PUBLICATION', actor, 'human approval', {
      approved_by: actor, approved_at: new Date().toISOString(),
    });
  }

  async function rejectStatistic(statisticId, { actor, reason }) {
    const statistic = await repos.statistics.byId(statisticId);
    if (!statistic) throw err.notFound('statistic');
    if (!reason) throw err.validation('rejection reason is required');
    return transition(statistic, 'REJECTED', actor, reason, { rejection_reason: reason });
  }

  // Manual context completion by a reviewer, then re-verification.
  async function updateContext(statisticId, patch, { actor }) {
    const statistic = await repos.statistics.byId(statisticId);
    if (!statistic) throw err.notFound('statistic');
    const allowed = ['population', 'geography', 'sample_size', 'methodology',
      'metric_name', 'metric_definition', 'observation_start', 'observation_end'];
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k)));
    await repos.statistics.addRevision(statistic, 'context updated by reviewer', actor);
    const updated = await repos.statistics.update(statisticId, clean);
    await repos.log('statistic', statisticId, 'context_update', actor, 'ok', { fields: Object.keys(clean) });
    return updated;
  }

  async function report() {
    const all = await repos.statistics.list();
    const by = (s) => all.filter((x) => x.verification_status === s);
    const sources = await repos.sources.list();
    return {
      approved: by('APPROVED_FOR_PUBLICATION').length,
      verified: by('VERIFIED').length,
      needs_human_review: by('NEEDS_HUMAN_REVIEW').map((s) => s.id),
      rejected: by('REJECTED').map((s) => ({ id: s.id, reason: s.rejection_reason })),
      stale: by('STALE').map((s) => s.id),
      source_unavailable: by('SOURCE_UNAVAILABLE').map((s) => s.id),
      sources_unavailable: sources
        .filter((s) => s.verification_status === 'unavailable').map((s) => s.id),
    };
  }

  return { verifyStatistic, approveStatistic, rejectStatistic, updateContext, report, transition };
}
