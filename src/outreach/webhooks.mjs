// Provider webhook signature verification helpers. Signatures are HTTPS-style
// HMAC-SHA256 hex digests over the canonical payload (or the exact raw body
// when the transport provides it). No provider-specific SDK is required.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { err } from '../core/errors.mjs';
import { stableStringify } from '../core/outbox.mjs';

export function signWebhookPayload(payload, secret, rawBody = null) {
  if (!secret) throw err.disabled('outreach webhook secret is not configured');
  const material = typeof rawBody === 'string' ? rawBody : stableStringify(payload);
  return createHmac('sha256', secret).update(material, 'utf8').digest('hex');
}

export function verifyWebhookSignature({
  payload, rawBody = null, signature, secret,
}) {
  if (!secret) throw err.disabled('outreach webhook secret is not configured');
  if (typeof signature !== 'string' || !signature.trim()) {
    throw err.unauthorized('webhook signature is required');
  }
  const provided = signature.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(provided)) {
    throw err.forbidden('webhook signature is malformed');
  }
  const supplied = Buffer.from(provided, 'hex');
  const candidates = [];
  if (typeof rawBody === 'string') candidates.push(rawBody);
  try { candidates.push(stableStringify(payload)); } catch { /* invalid payload handled below */ }
  try { candidates.push(JSON.stringify(payload)); } catch { /* ignore */ }
  for (const material of candidates) {
    const expected = createHmac('sha256', secret).update(material, 'utf8').digest();
    if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) return true;
  }
  throw err.forbidden('webhook signature is invalid');
}

export function normalizeWebhookEventType(raw) {
  const value = String(raw || '').trim().toLowerCase();
  const map = {
    delivered: 'delivered',
    delivery: 'delivered',
    accepted: 'accepted',
    sent: 'accepted',
    deferred: 'deferred',
    temporary_failure: 'deferred',
    failed: 'failed',
    failure: 'failed',
    permanent_failure: 'failed',
    rejected: 'failed',
    bounced: 'bounced',
    bounce: 'bounced',
    hard_bounce: 'bounced',
    complaint: 'complaint',
    complained: 'complaint',
    spam_complaint: 'complaint',
    replied: 'replied',
    reply: 'replied',
    unsubscribed: 'unsubscribed',
    unsubscribe: 'unsubscribed',
  };
  const mapped = map[value];
  if (!mapped) throw err.validation(`unsupported webhook event type ${raw}`);
  return mapped;
}
