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
  function registerDomain(input, actor) {
    const entry = validateRegistryEntry(input);
    const existing = repos.registry.byDomain(entry.domain);
    if (existing && existing.domain === entry.domain) return { entry: existing, deduplicated: true };
    const created = repos.registry.create(entry);
    repos.log('source', created.id, 'registry_add', actor, 'ok', { domain: entry.domain });
    return { entry: created, deduplicated: false };
  }

  // Register a source record without fetching. Dedup by canonical URL.
  function registerSource(input, actor) {
    const fields = validateSource(input);
    fields.canonical_url = canonicalizeUrl(fields.canonical_url);
    const existing = repos.sources.byCanonicalUrl(fields.canonical_url);
    if (existing) return { source: existing, deduplicated: true };
    const registryEntry = repos.registry.byDomain(fields.domain);
    if (!registryEntry) {
      throw err.forbidden(
        `domain ${fields.domain} is not in the source registry; register it first (allowlist)`);
    }
    const source = repos.sources.create({ ...fields, registry_id: registryEntry.id });
    repos.log('source', source.id, 'discover', actor, 'ok', { domain: fields.domain });
    return { source, deduplicated: false };
  }

  // Fetch a registered source, fingerprint its content, detect candidates,
  // and store them as DISCOVERED statistics bound to this source.
  async function ingestSource(sourceId, { topicId, actor }) {
    const source = repos.sources.byId(sourceId);
    if (!source) throw err.notFound('source');
    if (!repos.topics.byId(topicId)) throw err.notFound('topic');
    const allowedDomains = repos.registry.enabledDomains();
    const fetched = await fetcher.fetchText(source.source_url, { allowedDomains });
    const now = new Date().toISOString();
    if (!fetched.ok) {
      repos.sources.update(sourceId, { verification_status: 'unavailable', last_checked_at: now });
      repos.log('source', sourceId, 'ingest', actor, 'unavailable', { status: fetched.status });
      return { source: repos.sources.byId(sourceId), candidates: [], unavailable: true };
    }
    const contentFingerprint = fingerprint(fetched.finalUrl, fetched.text);
    const duplicate = repos.sources.byFingerprint(contentFingerprint);
    if (duplicate && duplicate.id !== sourceId) {
      repos.log('source', sourceId, 'ingest', actor, 'duplicate', { duplicate_of: duplicate.id });
      return { source, candidates: [], duplicateOf: duplicate.id };
    }
    repos.sources.update(sourceId, {
      content_fingerprint: contentFingerprint,
      last_checked_at: now,
      verification_status: 'verified',
      metadata: { ...source.metadata, final_url: fetched.finalUrl, text_length: fetched.text.length },
    });
    const candidates = detectCandidates(fetched.text).map((c) => repos.statistics.create({
      topic_id: topicId,
      source_id: sourceId,
      metric_definition: '',
      population: null, geography: null, sample_size: null, methodology: null,
      observation_start: null, observation_end: null,
      publication_date: source.publication_date,
      source_url: fetched.finalUrl,
      ...c,
    }));
    repos.log('source', sourceId, 'ingest', actor, 'ok', { candidates: candidates.length });
    return { source: repos.sources.byId(sourceId), candidates, text: fetched.text };
  }

  return { registerDomain, registerSource, ingestSource };
}
