// P08 shared content-governance constants and deterministic hashing helpers.
// Every hash is computed over canonical JSON so the same logical content has
// the same digest across the in-memory adapter and PostgreSQL jsonb storage.
import { createHash } from 'node:crypto';
import { stableStringify } from '../core/outbox.mjs';
import { EVIDENCE_CLASSES } from '../core/evidence.mjs';

export const BRIEF_STATUSES = ['draft', 'in_review', 'approved', 'rejected', 'archived'];
export const BRIEF_TRANSITIONS = Object.freeze({
  draft: ['in_review', 'archived'],
  in_review: ['approved', 'rejected', 'draft'],
  approved: ['archived'],
  rejected: ['draft', 'archived'],
  archived: [],
});

export const SEARCH_INTENTS = [
  'informational', 'commercial_investigation', 'comparison', 'navigational', 'research',
];

export const CONTENT_FORMATS = [
  'original_research', 'industry_benchmark', 'data_report', 'evidence_backed_guide',
  'technical_explainer', 'product_capability_explainer', 'comparison_methodology_report',
  'reference_resource',
];

// BRIGHT AI verified product scope (AIGAS Kernel is the shared architecture
// layer, never a sixth product).
export const TARGET_PRODUCTS = ['firewall', 'human_gate', 'risk_engine', 'ledger', 'secure_chat'];

export const BRIEF_OUTLINE_SECTIONS = [
  'findings', 'statistics_table', 'methodology', 'evidence_notes', 'evidence_gaps', 'related_links',
];

export const CLAIM_TYPES = ['quantitative', 'qualitative'];

export const CLAIM_STATUSES = [
  'DRAFT', 'EVIDENCE_REQUIRED', 'SUPPORTED', 'NEEDS_REVIEW', 'APPROVED', 'REJECTED', 'STALE',
];

export const CLAIM_TRANSITIONS = Object.freeze({
  DRAFT: ['EVIDENCE_REQUIRED', 'SUPPORTED', 'NEEDS_REVIEW', 'REJECTED', 'STALE'],
  // APPROVED stays reachable only when the review call supplies valid
  // evidence; assertClaimApprovable still refuses MISSING/MODEL_INFERENCE.
  EVIDENCE_REQUIRED: ['NEEDS_REVIEW', 'SUPPORTED', 'REJECTED', 'STALE', 'APPROVED'],
  SUPPORTED: ['NEEDS_REVIEW', 'APPROVED', 'REJECTED', 'STALE', 'EVIDENCE_REQUIRED'],
  NEEDS_REVIEW: ['APPROVED', 'REJECTED', 'EVIDENCE_REQUIRED', 'SUPPORTED', 'STALE'],
  APPROVED: ['STALE', 'REJECTED', 'NEEDS_REVIEW'],
  REJECTED: [],
  STALE: ['NEEDS_REVIEW', 'REJECTED', 'EVIDENCE_REQUIRED'],
});

export const CLAIM_EVIDENCE_CLASSES = EVIDENCE_CLASSES;

export const APPROVAL_DECISIONS = ['APPROVED', 'REJECTED'];

export const VALIDATION_VERSION = 'editorial-validator/1.0.0';

export const MAX_CONTENT_CHARS = 500_000;
export const MAX_CLAIM_TEXT = 4000;
export const MAX_EXCERPT = 4000;

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

const CLAIM_HASH_FIELDS = [
  'claim_key', 'claim_text', 'claim_type', 'section_ref', 'citation_no',
  'statistic_id', 'evidence_id', 'evidence_excerpt', 'source_url',
  'evidence_class', 'verification_status', 'provenance', 'explanation',
  'mandatory', 'reviewer', 'reviewed_at', 'review_note',
];

export function claimSnapshot(claims = []) {
  return [...claims]
    .sort((a, b) => String(a.claim_key).localeCompare(String(b.claim_key)))
    .map((claim) => Object.fromEntries(CLAIM_HASH_FIELDS.map((f) => [f, claim[f] ?? null])));
}

export function claimMapHash(claims = []) {
  return sha256Hex(stableStringify(claimSnapshot(claims)));
}

// Immutable hashes that an editorial approval is bound to.
export function computeArticleHashes(article, claims = []) {
  const content_sha256 = sha256Hex(article.content_html ?? '');
  const seo_sha256 = sha256Hex(stableStringify(article.seo ?? {}));
  const claim_map_hash = claimMapHash(claims);
  const snapshot_sha256 = sha256Hex(stableStringify({
    article_id: article.id,
    article_version: article.article_version,
    title: article.title ?? '',
    description: article.description ?? '',
    canonical_url: article.canonical_url ?? '',
    language: article.language ?? '',
    content_sha256,
    seo_sha256,
    claim_map_hash,
  }));
  return { content_sha256, seo_sha256, claim_map_hash, snapshot_sha256 };
}

export function providerMetricProvenanceComplete(provenance) {
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return false;
  const hasProperty = Boolean(
    (typeof provenance.source_property === 'string' && provenance.source_property.trim())
    || (typeof provenance.property === 'string' && provenance.property.trim()),
  );
  return Boolean(
    typeof provenance.provider === 'string' && provenance.provider.trim()
    && typeof provenance.metric_definition === 'string' && provenance.metric_definition.trim()
    && typeof provenance.extracted_at === 'string' && !Number.isNaN(Date.parse(provenance.extracted_at))
    && hasProperty,
  );
}
