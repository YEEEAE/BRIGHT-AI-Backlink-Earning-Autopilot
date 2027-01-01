// P09 contact privacy primitives.
// - Email addresses are encrypted at the application layer with AES-256-GCM
//   (authenticated encryption) using a key from environment configuration.
// - A separate HMAC-SHA256 key produces a normalized, searchable lookup hash
//   (never the raw address) for duplicate detection and suppression checks.
// - Missing keys fail closed: no email is stored and no hash is computed.
// - Key rotation: a ciphertext embeds a short key identifier; decryption tries
//   the current key and any configured previous keys.
import {
  createCipheriv, createDecipheriv, createHmac, createHash, randomBytes, timingSafeEqual,
} from 'node:crypto';
import { err } from '../core/errors.mjs';

const EMAIL_SYNTAX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 320;

export function parseKeyMaterial(raw, label = 'key') {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const value = raw.trim();
  let bytes = null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    bytes = Buffer.from(value, 'hex');
  } else {
    try { bytes = Buffer.from(value, 'base64url'); } catch { bytes = null; }
    if (!bytes || bytes.length !== 32) {
      try { bytes = Buffer.from(value, 'base64'); } catch { bytes = null; }
    }
  }
  if (!bytes || bytes.length !== 32) {
    throw err.validation(`${label} must be 32 bytes encoded as hex, base64 or base64url`);
  }
  return bytes;
}

export function keyIdFor(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

export function loadCryptoConfig(config = {}) {
  const current = parseKeyMaterial(config.contactEncryptionKey, 'AUTOPILOT_CONTACT_ENCRYPTION_KEY');
  const previous = [];
  const rawPrevious = typeof config.contactEncryptionPreviousKeys === 'string'
    ? config.contactEncryptionPreviousKeys.split(',').map((s) => s.trim()).filter(Boolean)
    : (Array.isArray(config.contactEncryptionPreviousKeys) ? config.contactEncryptionPreviousKeys : []);
  for (const raw of rawPrevious) {
    const key = parseKeyMaterial(raw, 'AUTOPILOT_CONTACT_ENCRYPTION_PREVIOUS_KEYS');
    if (key) previous.push(key);
  }
  const hashKey = parseKeyMaterial(config.contactHashKey, 'AUTOPILOT_CONTACT_HASH_KEY');
  return { current, previous, hashKey };
}

// Normalization is intentionally minimal (trim + lowercase). No provider
// probing or mailbox enumeration happens anywhere in the platform.
export function normalizeEmail(email) {
  if (typeof email !== 'string') throw err.validation('email must be a string');
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length > MAX_EMAIL_LENGTH || !EMAIL_SYNTAX.test(normalized)) {
    throw err.validation('email is not a syntactically valid address');
  }
  // Header-injection style control characters are never valid in an address.
  if (/[\r\n\t\0]/.test(normalized)) throw err.validation('email contains control characters');
  return normalized;
}

export function hashRecipient(recipient, config) {
  const { hashKey } = loadCryptoConfig(config);
  if (!hashKey) {
    throw err.disabled('contact hash key is not configured (AUTOPILOT_CONTACT_HASH_KEY); contact lookup fails closed');
  }
  const normalized = normalizeEmail(recipient);
  return createHmac('sha256', hashKey).update(normalized, 'utf8').digest('hex');
}

export function hashEmailWithKey(normalized, hashKey) {
  return createHmac('sha256', hashKey).update(normalized, 'utf8').digest('hex');
}

export function encryptEmail(email, config) {
  const { current } = loadCryptoConfig(config);
  if (!current) {
    throw err.disabled('contact encryption key is not configured (AUTOPILOT_CONTACT_ENCRYPTION_KEY); email storage fails closed');
  }
  const normalized = normalizeEmail(email);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', current, iv);
  cipher.setAAD(Buffer.from('brightai-outreach-contact-v1', 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    'v1',
    keyIdFor(current),
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    tag.toString('base64url'),
  ].join('.');
}

export function decryptEmail(payload, config) {
  const { current, previous } = loadCryptoConfig(config);
  if (typeof payload !== 'string') throw err.validation('encrypted email payload is invalid');
  const parts = payload.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') throw err.validation('encrypted email payload has an unsupported format');
  const [, keyId, ivB64, ciphertextB64, tagB64] = parts;
  const candidates = [current, ...previous].filter(Boolean);
  const key = candidates.find((k) => keyIdFor(k) === keyId);
  if (!key) {
    throw err.disabled('no configured key can decrypt this contact (key rotation mismatch)');
  }
  try {
    const iv = Buffer.from(ivB64, 'base64url');
    const ciphertext = Buffer.from(ciphertextB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from('brightai-outreach-contact-v1', 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // Do not leak ciphertext details or partial plaintext.
    throw err.validation('encrypted email failed authentication');
  }
}

export function isCurrentKey(payload, config) {
  const { current } = loadCryptoConfig(config);
  const parts = String(payload || '').split('.');
  if (!current || parts.length !== 5) return false;
  return parts[1] === keyIdFor(current);
}

export function maskEmailFromEncrypted(payload, config) {
  try {
    const normalized = decryptEmail(payload, config);
    const [local, domain] = normalized.split('@');
    const visible = local.slice(0, 1);
    return `${visible}${'*'.repeat(Math.max(1, local.length - 1))}@${domain}`;
  } catch {
    return '[encrypted]';
  }
}

export function signPayload(payload, secret) {
  if (!secret) throw err.disabled('signing secret is not configured');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body, 'utf8').digest('base64url');
  return `${body}.${sig}`;
}

export function verifySignedPayload(token, secret, { maxAgeMs = null, now = () => new Date() } = {}) {
  if (!secret) throw err.disabled('signing secret is not configured');
  if (typeof token !== 'string') throw err.validation('signed token is required');
  const parts = token.split('.');
  if (parts.length !== 2) throw err.validation('signed token is malformed');
  const [body, sig] = parts;
  const expected = createHmac('sha256', secret).update(body, 'utf8').digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw err.forbidden('signed token signature is invalid');
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
  catch { throw err.validation('signed token payload is malformed'); }
  if (maxAgeMs !== null && typeof payload?.iat === 'string') {
    const age = now().getTime() - Date.parse(payload.iat);
    if (!Number.isFinite(age) || age > maxAgeMs) throw err.forbidden('signed token has expired');
  }
  return payload;
}

export function hashToken(token) {
  return createHash('sha256').update(String(token), 'utf8').digest('hex');
}
