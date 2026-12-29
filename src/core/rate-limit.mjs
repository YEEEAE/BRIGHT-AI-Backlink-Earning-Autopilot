// Reliable rate limiting (P05-07): never trusts X-Forwarded-For unless the
// socket peer is an explicitly configured trusted proxy; buckets are keyed by
// SHA-256(scope:identifier:window) so no IP/actor/user identifier is stored.
// Storage is the shared adapter (PostgreSQL atomic upsert in production, the
// in-memory adapter in tests) so several application processes enforce one
// limit and old windows are evicted/cleaned.
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { err } from './errors.mjs';
import { parseIpv4, parseIpv6 } from './security.mjs';

export const RATE_LIMIT_SCOPES = ['public', 'tenant', 'actor'];

function ipv4ToInt(groups) {
  return ((groups[0] << 24) | (groups[1] << 16) | (groups[2] << 8) | groups[3]) >>> 0;
}

function normalizeIp(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (s.startsWith('::ffff:')) {
    const v4 = s.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  if (isIP(s) === 4) {
    const parsed = parseIpv4(s);
    return parsed ? parsed.join('.') : s;
  }
  if (isIP(s) === 6) {
    const groups = parseIpv6(s);
    if (!groups) return s.toLowerCase();
    // Canonical compressed form is not needed for equality; compare groups.
    return `v6:${groups.map((g) => g.toString(16)).join(':')}`;
  }
  return s.toLowerCase();
}

function ipInCidr(ip, cidr) {
  const [networkRaw, bitsRaw] = String(cidr).trim().split('/');
  const normalizedIp = normalizeIp(ip);
  const normalizedNet = normalizeIp(networkRaw);
  if (!normalizedIp || !normalizedNet) return false;
  if (bitsRaw === undefined) return normalizedIp === normalizedNet;
  const bits = Number(bitsRaw);
  if (!Number.isInteger(bits)) return false;
  if (normalizedIp.startsWith('v6:') || normalizedNet.startsWith('v6:')) {
    if (!normalizedIp.startsWith('v6:') || !normalizedNet.startsWith('v6:')) return false;
    if (bits < 0 || bits > 128) return false;
    const a = normalizedIp.slice(3).split(':').map((x) => Number.parseInt(x, 16));
    const b = normalizedNet.slice(3).split(':').map((x) => Number.parseInt(x, 16));
    let remaining = bits;
    for (let i = 0; i < 8 && remaining > 0; i += 1) {
      const take = Math.min(16, remaining);
      const mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
      if (((a[i] ^ b[i]) & mask) !== 0) return false;
      remaining -= take;
    }
    return true;
  }
  if (bits < 0 || bits > 32) return false;
  const a = parseIpv4(normalizedIp);
  const b = parseIpv4(normalizedNet);
  if (!a || !b) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return ((ipv4ToInt(a) & mask) >>> 0) === ((ipv4ToInt(b) & mask) >>> 0);
}

export function isTrustedProxy(ip, trustedProxies = []) {
  if (!ip || !Array.isArray(trustedProxies) || trustedProxies.length === 0) return false;
  const normalized = normalizeIp(ip);
  if (!normalized) return false;
  return trustedProxies.some((entry) => ipInCidr(normalized, entry));
}

// Resolve the client IP. Default: socket remoteAddress (unspoofable by the
// client). X-Forwarded-For is only consulted when the direct peer is a trusted
// proxy, walking right-to-left and stopping at the first untrusted hop (the
// standard left-most-untrusted selection).
export function resolveClientIp({ headers = {}, remoteAddress = null, trustedProxies = [] } = {}) {
  const peer = normalizeIp(remoteAddress) || 'unknown';
  if (!isTrustedProxy(peer, trustedProxies)) return peer;
  const raw = headers['x-forwarded-for'] || headers['X-Forwarded-For'];
  if (!raw) return peer;
  const chain = String(raw).split(',').map((s) => normalizeIp(s)).filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (!isTrustedProxy(chain[i], trustedProxies)) return chain[i];
  }
  return chain[0] || peer;
}

export function hashBucketKey(scope, identifier, windowStartMs) {
  return createHash('sha256')
    .update(`${scope}\n${identifier}\n${windowStartMs}`, 'utf8')
    .digest('hex');
}

export function createRateLimiter({
  adapter,
  windowMs = 60_000,
  limits = { public: 120, tenant: 600, actor: 300 },
  trustedProxies = [],
  now = () => new Date(),
  cleanupIntervalMs = 60_000,
  retentionMs = 5 * 60_000,
  maxMemoryEntries = 10_000,
} = {}) {
  if (!adapter) throw err.validation('rate limiter requires a storage adapter');
  let lastCleanup = 0;

  async function ensureCleanup(t) {
    if (t - lastCleanup < cleanupIntervalMs) return;
    lastCleanup = t;
    try {
      await adapter.cleanupRateLimit({
        before: new Date(t - Math.max(retentionMs, windowMs * 2)),
      });
    } catch {
      // Cleanup is best-effort; limits still enforced atomically.
    }
  }

  async function consume(scope, identifier, limit) {
    if (!RATE_LIMIT_SCOPES.includes(scope)) throw err.validation(`unknown rate-limit scope ${scope}`);
    if (!identifier) throw err.validation('rate-limit identifier is required');
    const max = Number(limit);
    if (!Number.isInteger(max) || max <= 0) throw err.validation('rate limit must be a positive integer');
    const t = now().getTime();
    const windowStartMs = Math.floor(t / windowMs) * windowMs;
    const key = hashBucketKey(scope, String(identifier), windowStartMs);
    await ensureCleanup(t);
    const { count } = await adapter.incrementRateLimit({
      key, scope, windowStart: new Date(windowStartMs), now: new Date(t),
    });
    if (count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((windowStartMs + windowMs - t) / 1000));
      const error = err.rateLimited();
      error.retry_after_seconds = retryAfterSeconds;
      throw error;
    }
    return { scope, remaining: Math.max(0, max - count), count, limit: max };
  }

  return {
    windowMs,
    limits,
    trustedProxies,
    resolveClientIp: (options) => resolveClientIp({ ...options, trustedProxies }),
    consume,
    checkPublic: ({ ip }) => consume('public', ip, limits.public),
    checkTenant: ({ tenantId }) => consume('tenant', tenantId, limits.tenant),
    checkActor: ({ actorId }) => consume('actor', actorId, limits.actor),
    check: async ({ scope, identifier }) => consume(scope, identifier, limits[scope]),
    async cleanup() {
      return adapter.cleanupRateLimit({
        before: new Date(now().getTime() - Math.max(retentionMs, windowMs * 2)),
      });
    },
    maxMemoryEntries,
  };
}
