// P09 contact registry. Email addresses are stored only as AES-256-GCM
// ciphertext plus an HMAC lookup hash; provenance is mandatory and mailbox
// probing/enumeration is never performed.
import { err } from '../core/errors.mjs';
import {
  encryptEmail, decryptEmail, hashRecipient, normalizeEmail, maskEmailFromEncrypted,
} from './crypto.mjs';

export const CONTACT_SOURCE_TYPES = Object.freeze([
  'publisher_website', 'public_page', 'official_directory', 'editorial_contact_form',
  'inbound_reply', 'opportunity_record', 'manual_operator', 'imported_list',
]);
export const CONTACT_STATUSES = Object.freeze([
  'active', 'unsubscribed', 'bounced', 'invalid', 'archived',
]);
export const CONTACT_VERIFICATION_STATUSES = Object.freeze([
  'unverified', 'operator_confirmed', 'bounced', 'invalid',
]);

function cleanOptionalText(value, field, max = 300) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw err.validation(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return trimmed;
}

function safeSourceUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw err.validation('source_url must be a string');
  let parsed;
  try { parsed = new URL(value.trim()); } catch { throw err.validation('source_url must be a valid URL'); }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw err.validation('source_url must use http or https');
  }
  if (parsed.username || parsed.password) {
    throw err.validation('source_url must not contain embedded credentials');
  }
  if (parsed.href.length > 2000) throw err.validation('source_url exceeds 2000 chars');
  return parsed.href;
}

function hasProvenanceReference(provenance, sourceUrl) {
  if (sourceUrl) return true;
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return false;
  return Boolean(
    provenance.source_url || provenance.source_reference || provenance.evidence_id
    || provenance.reference || provenance.opportunity_id || provenance.reply_message_id
    || provenance.captured_from,
  );
}

export function createContactService({
  store, config, audit = async () => {}, now = () => new Date(),
}) {
  function serialize(row) {
    if (!row) return null;
    const { email_ciphertext: _ciphertext, ...rest } = row;
    return {
      ...rest,
      email_masked: maskEmailFromEncrypted(row.email_ciphertext, config),
    };
  }

  async function getRaw(id) {
    const row = await store.get('outreach_contacts', id);
    if (!row) throw err.notFound('contact');
    return row;
  }

  async function findByHash(hash) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      throw err.validation('email_hash must be a 64-char hex digest');
    }
    return (await store.select('outreach_contacts', {
      where: [['email_hash', 'eq', hash]], limit: 1,
    }))[0] || null;
  }

  async function findByEmail(email) {
    const hash = hashRecipient(email, config);
    return findByHash(hash);
  }

  function buildFields(input, actor) {
    const sourceType = input?.source_type;
    if (!CONTACT_SOURCE_TYPES.includes(sourceType)) {
      throw err.validation(`source_type must be one of ${CONTACT_SOURCE_TYPES.join(', ')}`);
    }
    const provenance = input?.provenance;
    if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)
      || Object.keys(provenance).length === 0) {
      throw err.validation('provenance is required for every contact');
    }
    const sourceUrl = safeSourceUrl(input?.source_url ?? provenance.source_url ?? null);
    if (!hasProvenanceReference(provenance, sourceUrl)) {
      throw err.validation('contact provenance requires a source_url, source_reference, evidence_id or opportunity_id');
    }
    const normalized = normalizeEmail(input?.email);
    const [local, domain] = normalized.split('@');
    if (!local || !domain) throw err.validation('email is not a valid address');
    const emailHash = hashRecipient(normalized, config);
    const ciphertext = encryptEmail(normalized, config);
    const verification = input?.verification_status || 'unverified';
    if (!CONTACT_VERIFICATION_STATUSES.includes(verification)) {
      throw err.validation(`verification_status must be one of ${CONTACT_VERIFICATION_STATUSES.join(', ')}`);
    }
    return {
      email_ciphertext: ciphertext,
      email_hash: emailHash,
      email_domain: domain.toLowerCase(),
      display_name: cleanOptionalText(input?.display_name, 'display_name', 300),
      role_title: cleanOptionalText(input?.role_title, 'role_title', 200),
      organization: cleanOptionalText(input?.organization, 'organization', 300),
      source_type: sourceType,
      source_url: sourceUrl,
      provenance: { ...provenance, captured_at: provenance.captured_at || now().toISOString() },
      verification_status: verification,
      status: 'active',
      notes: cleanOptionalText(input?.notes, 'notes', 2000),
      created_by: actor,
      updated_by: null,
    };
  }

  async function create(input, { actor } = {}) {
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    const fields = buildFields(input, actor.trim());
    const existing = await findByHash(fields.email_hash);
    if (existing) throw err.conflict('a contact with this email already exists');
    const row = await store.insert('outreach_contacts', fields);
    await audit('outreach_contact', row.id, 'create', actor.trim(), 'ok', {
      email_domain: row.email_domain,
      source_type: row.source_type,
    });
    return serialize(row);
  }

  // Idempotent variant used when an operator-entered opportunity record or
  // draft supplies a recipient. It never overwrites the stored encrypted
  // address; the existing row is returned with deduplicated=true.
  async function ensureContact(input, { actor } = {}) {
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    const fields = buildFields(input, actor.trim());
    const existing = await findByHash(fields.email_hash);
    if (existing) return { contact: serialize(existing), deduplicated: true };
    const result = await store.insertIfAbsent('outreach_contacts', fields, ['tenant_id', 'email_hash']);
    if (result.inserted) {
      await audit('outreach_contact', result.row.id, 'create', actor.trim(), 'ok', {
        email_domain: result.row.email_domain,
        source_type: result.row.source_type,
      });
    }
    return { contact: serialize(result.row), deduplicated: !result.inserted };
  }

  async function update(id, patch = {}, { actor } = {}) {
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    const row = await getRaw(id);
    for (const forbidden of ['email', 'email_ciphertext', 'email_hash', 'email_domain']) {
      if (patch?.[forbidden] !== undefined) {
        throw err.validation('contact email is immutable; create a new contact to change recipients');
      }
    }
    const changes = { updated_by: actor.trim() };
    for (const field of ['display_name', 'role_title', 'organization']) {
      if (patch?.[field] !== undefined) changes[field] = cleanOptionalText(patch[field], field, 300);
    }
    if (patch?.notes !== undefined) changes.notes = cleanOptionalText(patch.notes, 'notes', 2000);
    if (patch?.verification_status !== undefined) {
      if (!CONTACT_VERIFICATION_STATUSES.includes(patch.verification_status)) {
        throw err.validation('invalid verification_status');
      }
      changes.verification_status = patch.verification_status;
    }
    if (patch?.status !== undefined) {
      if (!CONTACT_STATUSES.includes(patch.status)) throw err.validation('invalid contact status');
      changes.status = patch.status;
    }
    if (patch?.provenance !== undefined) {
      if (!patch.provenance || typeof patch.provenance !== 'object' || Array.isArray(patch.provenance)
        || Object.keys(patch.provenance).length === 0) {
        throw err.validation('provenance must be a non-empty object');
      }
      changes.provenance = { ...row.provenance, ...patch.provenance };
    }
    if (patch?.source_url !== undefined) changes.source_url = safeSourceUrl(patch.source_url);
    const updated = await store.update('outreach_contacts', id, changes);
    await audit('outreach_contact', id, 'update', actor.trim(), 'ok', {
      fields: Object.keys(changes).filter((k) => k !== 'updated_by'),
      email_domain: row.email_domain,
    });
    return serialize(updated);
  }

  async function setStatusByHash(emailHash, status, { actor = 'system', reason = null } = {}) {
    if (!CONTACT_STATUSES.includes(status)) throw err.validation('invalid contact status');
    const row = await findByHash(emailHash);
    if (!row) return null;
    const updated = await store.update('outreach_contacts', row.id, {
      status,
      verification_status: ['bounced', 'invalid'].includes(status) ? status : row.verification_status,
      updated_by: actor,
    });
    await audit('outreach_contact', row.id, `status_${status}`, actor, 'ok', {
      reason: reason || null, email_domain: row.email_domain,
    });
    return updated;
  }

  async function markStatus(id, status, { actor = 'system' } = {}) {
    return update(id, { status }, { actor });
  }

  function decrypt(row) {
    return decryptEmail(row.email_ciphertext, config);
  }

  return {
    create,
    ensureContact,
    update,
    markStatus,
    setStatusByHash,
    get: async (id) => serialize(await getRaw(id)),
    getRaw,
    findByHash,
    findByEmail,
    decrypt,
    serialize,
    list: async ({ status = null, domain = null, limit = 100 } = {}) => {
      const where = [];
      if (status) where.push(['status', 'eq', status]);
      if (domain) where.push(['email_domain', 'eq', String(domain).toLowerCase()]);
      const rows = await store.select('outreach_contacts', {
        where, orderBy: [['created_at', 'desc']], limit: Math.min(200, Math.max(1, Number(limit) || 100)),
      });
      return rows.map(serialize);
    },
  };
}
