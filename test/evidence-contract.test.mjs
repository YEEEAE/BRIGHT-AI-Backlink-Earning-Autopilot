// P03-06: evidence & provenance contract validation tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEvidenceRecord,
  validateEvidenceRecord,
  assertEvidenceIntegrity,
  computeEvidenceIntegrity,
  numericEvidenceValue,
  EVIDENCE_CLASSES,
  EVIDENCE_CONTRACT_VERSION,
} from '../src/core/evidence.mjs';
import { testEngine, approvedStatistic } from './helpers.mjs';

const baseEvidence = {
  evidence_id: 'ev_test_001',
  tenant_id: 'tenant-test',
  source_url: 'https://example.gov.sa/report',
  canonical_url: 'https://example.gov.sa/report',
  captured_at: '2026-12-29T10:00:00.000Z',
  content_fingerprint: 'a'.repeat(64),
  evidence_type: 'STATISTIC_SOURCE_EXCERPT',
  exact_excerpt: '42% of participating enterprises reported shadow AI use by employees',
  evidence_class: 'FACT_VERIFIED',
  extracted_value: '42',
  verified_value: '42',
  verification_method: 'deterministic-verifier',
  verification_version: 'deterministic-verifier/1.0.0',
  verification_result: 'pass',
  actor: 'tester',
  related_type: 'statistic',
  related_id: 'stat-001',
};

test('evidence contract: valid FACT_VERIFIED record carries integrity and version', () => {
  const record = createEvidenceRecord(baseEvidence);
  assert.equal(record.contract_version, EVIDENCE_CONTRACT_VERSION);
  assert.equal(record.evidence_integrity.algorithm, 'sha256');
  assert.match(record.evidence_integrity.digest, /^[a-f0-9]{64}$/);
  assert.equal(assertEvidenceIntegrity(record), true);
  assert.equal(numericEvidenceValue(record), 42);
  assert.deepEqual(EVIDENCE_CLASSES, [
    'FACT_VERIFIED', 'PROVIDER_METRIC', 'OPERATOR_ESTIMATE', 'MODEL_INFERENCE', 'MISSING',
  ]);
});

test('evidence contract: evidence_id is generated when omitted and digest matches', () => {
  const { evidence_id, ...withoutId } = baseEvidence;
  const record = createEvidenceRecord(withoutId);
  assert.match(record.evidence_id, /^ev_[0-9a-f-]{36}$/);
  assert.equal(assertEvidenceIntegrity(record), true);
  assert.equal(
    computeEvidenceIntegrity(record).digest,
    record.evidence_integrity.digest,
  );
});

test('evidence contract: MISSING never becomes zero and must not carry a value or pass', () => {
  const missing = createEvidenceRecord({
    ...baseEvidence,
    evidence_class: 'MISSING',
    evidence_type: 'HTTP_RESPONSE',
    exact_excerpt: null,
    extracted_value: null,
    verified_value: null,
    verification_result: 'not_verified',
  });
  assert.equal(numericEvidenceValue(missing), null);
  assert.equal(missing.extracted_value, null);

  assert.throws(() => createEvidenceRecord({
    ...baseEvidence,
    evidence_class: 'MISSING',
    extracted_value: 0,
    verified_value: null,
    verification_result: 'not_verified',
  }), /missing is not zero/i);

  assert.throws(() => createEvidenceRecord({
    ...baseEvidence,
    evidence_class: 'MISSING',
    exact_excerpt: null,
    extracted_value: null,
    verified_value: null,
    verification_result: 'pass',
  }), /not_verified/);
});

test('evidence contract: class rules distinguish facts, provider metrics, estimates and model output', () => {
  const provider = createEvidenceRecord({
    ...baseEvidence,
    evidence_id: 'ev_provider',
    evidence_class: 'PROVIDER_METRIC',
    evidence_type: 'PROVIDER_REPORT',
    verification_method: 'provider-import',
    verification_version: 'provider-contract/1.0.0',
    verification_result: 'partial',
    exact_excerpt: 'Referring domains: 12',
    extracted_value: '12',
    verified_value: null,
  });
  assert.equal(numericEvidenceValue(provider), 12);

  assert.throws(() => createEvidenceRecord({
    ...baseEvidence,
    evidence_id: 'ev_model_pass',
    evidence_class: 'MODEL_INFERENCE',
    evidence_type: 'MODEL_EXTRACTION',
    verification_result: 'pass',
  }), /MODEL_INFERENCE/);

  const inference = createEvidenceRecord({
    ...baseEvidence,
    evidence_id: 'ev_model_partial',
    evidence_class: 'MODEL_INFERENCE',
    evidence_type: 'MODEL_EXTRACTION',
    verification_result: 'partial',
    verified_value: null,
  });
  assert.equal(inference.verification_result, 'partial');

  assert.throws(() => createEvidenceRecord({
    ...baseEvidence,
    evidence_id: 'ev_fact_fail',
    evidence_class: 'FACT_VERIFIED',
    verification_result: 'fail',
  }), /FACT_VERIFIED/);

  assert.equal(numericEvidenceValue({ evidence_class: 'FACT_VERIFIED', verification_result: 'fail', verified_value: '42' }), null);
});

test('evidence contract: required fields and formats are enforced', () => {
  const cases = [
    [{ ...baseEvidence, source_url: 'http://example.gov.sa/report' }, /https/i],
    [{ ...baseEvidence, canonical_url: 'https://user:pass@example.gov.sa/report' }, /credential/i],
    [{ ...baseEvidence, actor: '' }, /actor is required/],
    [{ ...baseEvidence, evidence_class: 'UNVERIFIED' }, /evidence_class/],
    [{ ...baseEvidence, evidence_type: 'NOPE' }, /evidence_type/],
    [{ ...baseEvidence, content_fingerprint: 'abc123' }, /sha256/],
    [{ ...baseEvidence, captured_at: 'not-a-date' }, /captured_at/],
    [{ ...baseEvidence, related_type: 'unknown' }, /related_type/],
    [{ ...baseEvidence, related_id: '' }, /related_id is required/],
    [{ ...baseEvidence, verification_result: 'verified' }, /verification_result/],
    [{ ...baseEvidence, exact_excerpt: '' }, /exact_excerpt/],
    [{ ...baseEvidence, verification_method: '' }, /verification_method is required/],
    [{ ...baseEvidence, verification_version: '' }, /verification_version is required/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => validateEvidenceRecord(input), pattern);
  }
  const { evidence_id, ...withoutId } = baseEvidence;
  assert.throws(() => validateEvidenceRecord(withoutId), /evidence_id is required/);
});

test('evidence contract: tampering breaks integrity verification', () => {
  const record = createEvidenceRecord(baseEvidence);
  const tampered = { ...record, exact_excerpt: 'a different excerpt' };
  assert.throws(() => assertEvidenceIntegrity(tampered), /integrity mismatch|does not match/);
  assert.throws(() => validateEvidenceRecord(tampered), /integrity/);
  assert.throws(() => assertEvidenceIntegrity({ ...record, evidence_integrity: null }), /missing/);
});

test('numericEvidenceValue parses Arabic-Indic digits and decimal commas', () => {
  const rec = (raw) => ({ evidence_class: 'FACT_VERIFIED', verification_result: 'pass', verified_value: raw });
  assert.equal(numericEvidenceValue(rec('١٢٫٥')), 12.5);
  assert.equal(numericEvidenceValue(rec('12,5')), 12.5);
  assert.equal(numericEvidenceValue(rec('1,200')), 1200);
  assert.equal(numericEvidenceValue(rec('1,234.5')), 1234.5);
  assert.equal(numericEvidenceValue(rec('٤٢٪')), null);
  assert.equal(numericEvidenceValue(rec('abc')), null);
});

test('existing verification evidence rows expose provenance fields the contract maps onto', async () => {
  const engine = await testEngine();
  const { statistic } = await approvedStatistic(engine);
  const rows = await engine.repos.evidence.byStatistic(statistic.id);
  assert.ok(rows.length >= 3);
  for (const row of rows) {
    assert.ok(row.source_id, 'evidence must carry source_id');
    assert.ok(row.evidence_type, 'evidence must carry evidence_type');
    assert.ok(row.verification_result, 'evidence must carry verification_result');
    assert.match(row.verifier_version, /^deterministic-verifier\//);
  }
});
