// Evidence & provenance contract (P03-06). One engineering shape for every
// stored claim: source URL, canonical URL, capture time, content fingerprint,
// exact excerpt, verification method/version/result, actor, related entity,
// evidence class and a tamper-evident integrity digest.
// Missing data is explicit (MISSING) and is never coerced to numeric zero.
import { createHash, randomUUID } from 'node:crypto';
import { err } from './errors.mjs';
import { httpsUrl } from './schema.mjs';
import { normalizeDigits } from './security.mjs';

export const EVIDENCE_CONTRACT_VERSION = 'evidence/1.0.0';

export const EVIDENCE_CLASSES = [
  'FACT_VERIFIED',
  'PROVIDER_METRIC',
  'OPERATOR_ESTIMATE',
  'MODEL_INFERENCE',
  'MISSING',
];

export const EVIDENCE_TYPES = [
  'HTTP_RESPONSE',
  'HTML_EXCERPT',
  'ANCHOR_PRESENT',
  'ANCHOR_ABSENT',
  'CANONICAL_TAG',
  'TARGET_LINK_TOUCH',
  'STATISTIC_SOURCE_EXCERPT',
  'PROVIDER_REPORT',
  'OPERATOR_NOTE',
  'MODEL_EXTRACTION',
];

export const VERIFICATION_RESULTS = ['pass', 'partial', 'fail', 'not_verified'];
export const RELATED_TYPES = ['statistic', 'opportunity', 'backlink', 'backlink_check', 'discovery_candidate', 'aeo_observation'];

const INTEGRITY_FIELDS = [
  'evidence_id', 'tenant_id', 'source_url', 'canonical_url', 'captured_at',
  'content_fingerprint', 'evidence_type', 'exact_excerpt', 'evidence_class',
  'extracted_value', 'verified_value', 'verification_method',
  'verification_version', 'verification_result', 'actor', 'related_type',
  'related_id', 'contract_version',
];

function reqString(obj, field, { max = 2000 } = {}) {
  const v = obj?.[field];
  if (typeof v !== 'string' || !v.trim()) throw err.validation(`${field} is required`);
  if (v.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return v.trim();
}

function optValue(v, field) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number' && !Number.isFinite(v)) {
    throw err.validation(`${field} must be a finite number or string`);
  }
  if (typeof v !== 'number' && typeof v !== 'string') {
    throw err.validation(`${field} must be a finite number or string`);
  }
  return typeof v === 'string' ? v : v;
}

function canonicalRecord(record) {
  return Object.fromEntries(INTEGRITY_FIELDS.map((f) => [f, record[f] ?? null]));
}

export function computeEvidenceIntegrity(record) {
  const digest = createHash('sha256')
    .update(JSON.stringify(canonicalRecord(record)))
    .digest('hex');
  return { algorithm: 'sha256', digest };
}

export function validateEvidenceRecord(input) {
  if (!input || typeof input !== 'object') throw err.validation('evidence record must be an object');
  const evidenceClass = reqString(input, 'evidence_class', { max: 40 });
  if (!EVIDENCE_CLASSES.includes(evidenceClass)) {
    throw err.validation(`evidence_class must be one of ${EVIDENCE_CLASSES.join(', ')}`);
  }
  const evidenceType = reqString(input, 'evidence_type', { max: 60 });
  if (!EVIDENCE_TYPES.includes(evidenceType)) {
    throw err.validation(`evidence_type must be one of ${EVIDENCE_TYPES.join(', ')}`);
  }
  const verificationResult = reqString(input, 'verification_result', { max: 40 });
  if (!VERIFICATION_RESULTS.includes(verificationResult)) {
    throw err.validation(`verification_result must be one of ${VERIFICATION_RESULTS.join(', ')}`);
  }
  const relatedType = reqString(input, 'related_type', { max: 40 });
  if (!RELATED_TYPES.includes(relatedType)) {
    throw err.validation(`related_type must be one of ${RELATED_TYPES.join(', ')}`);
  }
  const source = httpsUrl(reqString(input, 'source_url', { max: 2000 }), 'source_url');
  const canonical = httpsUrl(reqString(input, 'canonical_url', { max: 2000 }), 'canonical_url');
  const capturedAt = reqString(input, 'captured_at', { max: 40 });
  if (Number.isNaN(Date.parse(capturedAt))) {
    throw err.validation('captured_at must be a valid ISO timestamp');
  }
  const fingerprint = reqString(input, 'content_fingerprint', { max: 128 }).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw err.validation('content_fingerprint must be a sha256 hex digest');
  }
  const evidenceId = reqString(input, 'evidence_id', { max: 128 });
  const actor = reqString(input, 'actor', { max: 200 });
  const method = reqString(input, 'verification_method', { max: 120 });
  const version = reqString(input, 'verification_version', { max: 120 });
  const relatedId = reqString(input, 'related_id', { max: 200 });
  const tenantId = input.tenant_id === undefined || input.tenant_id === null
    ? null
    : reqString(input, 'tenant_id', { max: 100 });
  const extractedValue = optValue(input.extracted_value, 'extracted_value');
  const verifiedValue = optValue(input.verified_value, 'verified_value');
  const excerpt = input.exact_excerpt === undefined || input.exact_excerpt === null
    ? null
    : String(input.exact_excerpt);
  if (excerpt !== null && excerpt.length > 4000) {
    throw err.validation('exact_excerpt exceeds 4000 chars');
  }

  if (evidenceClass === 'MISSING') {
    // Missing is a first-class state: no surrogate zero, no fabricated pass.
    if (extractedValue !== null || verifiedValue !== null) {
      throw err.validation('MISSING evidence must not carry a value (missing is not zero)');
    }
    if (verificationResult !== 'not_verified') {
      throw err.validation('MISSING evidence must have verification_result=not_verified');
    }
  } else {
    if (excerpt === null || !excerpt.trim()) {
      throw err.validation('exact_excerpt is required for non-MISSING evidence');
    }
    if (evidenceClass === 'FACT_VERIFIED') {
      if (!['pass', 'partial'].includes(verificationResult)) {
        throw err.validation('FACT_VERIFIED requires verification_result pass or partial');
      }
      if (verifiedValue === null) {
        throw err.validation('FACT_VERIFIED requires a verified_value');
      }
    }
    if (['PROVIDER_METRIC', 'OPERATOR_ESTIMATE', 'MODEL_INFERENCE'].includes(evidenceClass)
      && extractedValue === null && verifiedValue === null) {
      throw err.validation(`${evidenceClass} requires a value or explicit MISSING class`);
    }
    if (evidenceClass === 'MODEL_INFERENCE' && verificationResult === 'pass') {
      throw err.validation('MODEL_INFERENCE cannot be recorded as verified pass without human review');
    }
  }

  const record = {
    evidence_id: evidenceId,
    tenant_id: tenantId,
    source_url: source.href,
    canonical_url: canonical.href,
    captured_at: new Date(capturedAt).toISOString(),
    content_fingerprint: fingerprint,
    evidence_type: evidenceType,
    exact_excerpt: excerpt,
    evidence_class: evidenceClass,
    extracted_value: extractedValue,
    verified_value: verifiedValue,
    verification_method: method,
    verification_version: version,
    verification_result: verificationResult,
    actor,
    related_type: relatedType,
    related_id: relatedId,
    contract_version: EVIDENCE_CONTRACT_VERSION,
  };
  if (input.evidence_integrity !== undefined && input.evidence_integrity !== null) {
    validateIntegrityShape(input.evidence_integrity);
    const expected = computeEvidenceIntegrity(record);
    if (input.evidence_integrity.digest !== expected.digest
      || input.evidence_integrity.algorithm !== expected.algorithm) {
      throw err.conflict('evidence integrity digest does not match record');
    }
    record.evidence_integrity = expected;
  }
  return record;
}

function validateIntegrityShape(integrity) {
  if (!integrity || typeof integrity !== 'object'
    || integrity.algorithm !== 'sha256'
    || typeof integrity.digest !== 'string'
    || !/^[a-f0-9]{64}$/.test(integrity.digest)) {
    throw err.validation('evidence_integrity must be { algorithm: "sha256", digest }');
  }
}

export function createEvidenceRecord(input) {
  const withId = input?.evidence_id ? input : { ...input, evidence_id: `ev_${randomUUID()}` };
  const record = validateEvidenceRecord(withId);
  record.evidence_integrity = computeEvidenceIntegrity(record);
  return record;
}

export function assertEvidenceIntegrity(record) {
  if (!record?.evidence_integrity) throw err.validation('evidence_integrity is missing');
  validateIntegrityShape(record.evidence_integrity);
  const actual = computeEvidenceIntegrity(record);
  if (record.evidence_integrity.algorithm !== actual.algorithm
    || record.evidence_integrity.digest !== actual.digest) {
    throw err.conflict('evidence integrity mismatch: record was modified');
  }
  return true;
}

function parseLocalizedNumber(raw) {
  let s = normalizeDigits(String(raw)).trim().replace(/\s/g, '');
  // Decimal vs thousands separator:
  //  - both '.' and ',' -> '.' is decimal, ',' is thousands
  //  - only ',' -> one comma followed by 1-2 digits is a decimal comma (12,5 -> 12.5);
  //    otherwise commas are thousands separators (1,200 -> 1200)
  if (s.includes('.') && s.includes(',')) {
    s = s.replaceAll(',', '');
  } else if (s.includes(',')) {
    const parts = s.split(',');
    if (parts.length === 2 && /^\d{1,2}$/.test(parts[1]) && parts[0].length <= 15) {
      s = `${parts[0]}.${parts[1]}`;
    } else {
      s = s.replaceAll(',', '');
    }
  }
  if (!/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(s)) return null;
  const parsed = Number(s);
  return Number.isFinite(parsed) ? parsed : null;
}

// Converts an evidence record to a numeric signal without inventing zero.
// MISSING, null, non-numeric or failed verification -> null (not 0).
// Arabic-Indic digits (١٢٫٥) and decimal commas (12,5) are parsed correctly.
export function numericEvidenceValue(record) {
  if (!record || record.evidence_class === 'MISSING') return null;
  if (record.verification_result === 'fail') return null;
  const raw = record.verified_value ?? record.extracted_value;
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  return parseLocalizedNumber(raw);
}
