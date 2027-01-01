// P09 suppression / do-not-contact registry. Suppression rows are append-only:
// an opt-out, complaint or hard bounce can never be silently removed. Checks
// match both the HMAC email hash and the recipient domain.
import { err } from '../core/errors.mjs';
import { hashRecipient, normalizeEmail } from './crypto.mjs';

export const SUPPRESSION_REASONS = Object.freeze([
  'unsubscribe', 'hard_bounce', 'complaint', 'manual', 'legal', 'role_address', 'invalid_recipient',
]);

function validHash(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw err.validation('email_hash must be a 64-char hex digest');
  }
  return value;
}

function validDomain(value) {
  if (typeof value !== 'string') throw err.validation('domain must be a string');
  const domain = value.trim().toLowerCase();
  if (!domain || domain.length > 253 || !/^[a-z0-9.-]+$/.test(domain) || domain.startsWith('.') || domain.endsWith('.')) {
    throw err.validation('domain is not valid');
  }
  return domain;
}

export function createSuppressionService({
  store, config, audit = async () => {}, now = () => new Date(),
}) {
  async function add(input = {}, { actor = 'system' } = {}) {
    if (!SUPPRESSION_REASONS.includes(input.reason)) {
      throw err.validation(`reason must be one of ${SUPPRESSION_REASONS.join(', ')}`);
    }
    let emailHash = input.email_hash || null;
    let domain = input.email_domain || input.domain || null;
    if (!emailHash && input.email) {
      const normalized = normalizeEmail(input.email);
      emailHash = hashRecipient(normalized, config);
      domain = domain || normalized.split('@')[1];
    }
    let scope;
    let suppressionKey;
    if (input.scope === 'domain' || (input.scope !== 'email' && !emailHash && domain)) {
      scope = 'domain';
      domain = validDomain(domain);
      emailHash = null;
      suppressionKey = `domain:${domain}`;
    } else {
      scope = 'email';
      emailHash = validHash(emailHash);
      domain = domain ? validDomain(domain) : null;
      suppressionKey = `email:${emailHash}`;
    }
    const fields = {
      suppression_key: suppressionKey,
      scope,
      email_hash: emailHash,
      email_domain: domain,
      reason: input.reason,
      source: typeof input.source === 'string' && input.source.trim()
        ? input.source.trim().slice(0, 200) : 'operator',
      campaign_id: input.campaign_id || null,
      message_id: input.message_id || null,
      occurred_at: input.occurred_at
        ? new Date(input.occurred_at).toISOString() : now().toISOString(),
      recorded_by: actor,
      evidence: input.evidence && typeof input.evidence === 'object' && !Array.isArray(input.evidence)
        ? input.evidence : {},
    };
    const result = await store.insertIfAbsent(
      'outreach_suppressions', fields, ['tenant_id', 'suppression_key'],
    );
    if (result.inserted) {
      await audit('outreach_suppression', result.row.id, 'add', actor, 'ok', {
        scope, reason: fields.reason, source: fields.source,
      });
    }
    return { suppression: result.row, deduplicated: !result.inserted };
  }

  async function check({ email = null, emailHash = null, email_hash = null, domain = null } = {}) {
    const hash = emailHash || email_hash || (email ? hashRecipient(email, config) : null);
    const normalizedDomain = domain ? validDomain(domain) : (email ? normalizeEmail(email).split('@')[1] : null);
    const hits = [];
    if (hash) {
      const row = (await store.select('outreach_suppressions', {
        where: [['suppression_key', 'eq', `email:${validHash(hash)}`]], limit: 1,
      }))[0];
      if (row) hits.push(row);
    }
    if (normalizedDomain) {
      const row = (await store.select('outreach_suppressions', {
        where: [['suppression_key', 'eq', `domain:${validDomain(normalizedDomain)}`]], limit: 1,
      }))[0];
      if (row && !hits.some((h) => h.id === row.id)) hits.push(row);
    }
    return { suppressed: hits.length > 0, matched: hits, email_hash: hash || null, domain: normalizedDomain || null };
  }

  async function isSuppressed(contact) {
    if (!contact) return { suppressed: false, matched: [] };
    return check({ emailHash: contact.email_hash, domain: contact.email_domain });
  }

  return {
    add,
    check,
    isSuppressed,
    list: ({ scope = null, reason = null } = {}) => {
      const where = [];
      if (scope) where.push(['scope', 'eq', scope]);
      if (reason) where.push(['reason', 'eq', reason]);
      return store.select('outreach_suppressions', {
        where, orderBy: [['created_at', 'desc']],
      });
    },
  };
}
