// Discovery + ingestion (spec §4). Registry-driven allowlist, fingerprint
// dedup, deterministic candidate-statistic detection that works with NO model.
// Candidates are DISCOVERED only — detection never implies correctness.
import { validateRegistryEntry, validateSource } from '../core/schema.mjs';
import { normalizeDigits } from '../core/security.mjs';
import { fingerprint } from '../core/store.mjs';
import { err } from '../core/errors.mjs';

export function canonicalizeUrl(raw) {
  const u = new URL(raw);
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) {
    if (key.startsWith('utm_') || key === 'fbclid' || key === 'gclid') u.searchParams.delete(key);
  }
  return u.href;
}

// Deterministic candidate detection: percentages and large counts with the
// surrounding sentence as excerpt. Context judgement is verification's job.
export function detectCandidates(text, { max = 50 } = {}) {
  const normalized = normalizeDigits(text);
  const sentences = normalized.split(/(?<=[.!؟\n])\s+/).filter((s) => s.trim().length > 10);
  const candidates = [];
  const seen = new Set();
  for (const sentence of sentences) {
    const matches = sentence.matchAll(/(\d+(?:[.,]\d+)?)\s*(%|percent|بالمئة|في المئة)/gi);
    for (const m of matches) {
      const value = Number(m[1].replace(',', '.'));
      const excerpt = sentence.trim().slice(0, 1000);
      const key = `${value}|${excerpt}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        metric_name: excerpt.slice(0, 200),
        metric_value: value,
        metric_unit: '%',
        source_excerpt: excerpt,
      });
      if (candidates.length >= max) return candidates;
    }
  }
  return candidates;
}

export function createDiscoveryService({ repos, fetcher }) {
  async function registerDomain(input, actor) {
    const entry = validateRegistryEntry(input);
    const existing = await repos.registry.byDomain(entry.domain);
    if (existing && existing.domain === entry.domain) return { entry: existing, deduplicated: true };
    const created = await repos.registry.create(entry);
    await repos.log('source', created.id, 'registry_add', actor, 'ok', { domain: entry.domain });
    return { entry: created, deduplicated: false };
  }

  // Register a source record without fetching. Dedup by canonical URL.
  async function registerSource(input, actor) {
    const fields = validateSource(input);
    fields.canonical_url = canonicalizeUrl(fields.canonical_url);
    const existing = await repos.sources.byCanonicalUrl(fields.canonical_url);
    if (existing) return { source: existing, deduplicated: true };
    const registryEntry = await repos.registry.byDomain(fields.domain);
    if (!registryEntry || registryEntry.approval_status !== 'approved' || registryEntry.enabled !== true) {
      throw err.forbidden(
        `domain ${fields.domain} is not approved and enabled for discovery`);
    }
    const source = await repos.sources.create({ ...fields, registry_id: registryEntry.id });
    await repos.log('source', source.id, 'discover', actor, 'ok', { domain: fields.domain });
    return { source, deduplicated: false };
  }

  // Fetch a registered source, fingerprint its content, detect candidates,
  // and store them as DISCOVERED statistics bound to this source.
  async function ingestSource(sourceId, { topicId, actor }) {
    const source = await repos.sources.byId(sourceId);
    if (!source) throw err.notFound('source');
    if (!await repos.topics.byId(topicId)) throw err.notFound('topic');
    const allowedDomains = await repos.registry.enabledDomains();
    const fetched = await fetcher.fetchText(source.source_url, { allowedDomains });
    const now = new Date().toISOString();
    if (!fetched.ok) {
      await repos.sources.update(sourceId, { verification_status: 'unavailable', last_checked_at: now });
      await repos.log('source', sourceId, 'ingest', actor, 'unavailable', { status: fetched.status });
      return { source: await repos.sources.byId(sourceId), candidates: [], unavailable: true };
    }
    const contentFingerprint = fingerprint(fetched.finalUrl, fetched.text);
    const duplicate = await repos.sources.byFingerprint(contentFingerprint);
    if (duplicate && duplicate.id !== sourceId) {
      await repos.log('source', sourceId, 'ingest', actor, 'duplicate', { duplicate_of: duplicate.id });
      return { source, candidates: [], duplicateOf: duplicate.id };
    }
    await repos.sources.update(sourceId, {
      content_fingerprint: contentFingerprint,
      last_checked_at: now,
      verification_status: 'verified',
      metadata: { ...source.metadata, final_url: fetched.finalUrl, text_length: fetched.text.length },
    });
    const candidates = [];
    // Re-ingest must be idempotent: candidates already stored for this source
    // (same excerpt/value/name) are skipped instead of creating duplicates.
    const existing = await repos.statistics.bySource(sourceId);
    const seen = new Set(existing.map((s) => `${s.metric_name}|${s.metric_value}|${s.source_excerpt}`));
    let skippedDuplicates = 0;
    for (const c of detectCandidates(fetched.text)) {
      const key = `${c.metric_name}|${c.metric_value}|${c.source_excerpt}`;
      if (seen.has(key)) { skippedDuplicates += 1; continue; }
      seen.add(key);
      candidates.push(await repos.statistics.create({
        topic_id: topicId,
        source_id: sourceId,
        metric_definition: '',
        population: null, geography: null, sample_size: null, methodology: null,
        observation_start: null, observation_end: null,
        publication_date: source.publication_date,
        source_url: fetched.finalUrl,
        ...c,
      }));
    }
    await repos.log('source', sourceId, 'ingest', actor, 'ok', {
      candidates: candidates.length, skipped_duplicates: skippedDuplicates,
    });
    return {
      source: await repos.sources.byId(sourceId), candidates,
      skipped_duplicates: skippedDuplicates, text: fetched.text,
    };
  }

  return { registerDomain, registerSource, ingestSource };
}
