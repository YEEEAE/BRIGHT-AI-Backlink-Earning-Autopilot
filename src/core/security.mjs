// SSRF-safe URL validation, HTML escaping, rate limiting, digit normalization.
import { err } from './errors.mjs';

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// Arabic-Indic and Eastern Arabic digits -> ASCII, Arabic percent sign -> %.
export function normalizeDigits(text) {
  return String(text ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .replaceAll('٪', '%')
    .replaceAll('٬', ',')
    .replaceAll('٫', '.');
}

function ipv4Parts(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return m ? m.slice(1).map(Number) : null;
}
export function isPrivateIp(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  const p = ipv4Parts(h);
  if (!p) return false;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)          // link-local incl. cloud metadata 169.254.169.254
    || (a === 100 && b >= 64 && b <= 127) // CGNAT
    || a >= 224;                          // multicast / reserved
}

const BLOCKED_HOSTS = new Set(['localhost', 'metadata.google.internal']);
export function assertSafeUrl(rawUrl, { allowedDomains = null } = {}) {
  let u;
  try { u = new URL(rawUrl); } catch { throw err.validation('invalid URL'); }
  if (u.protocol !== 'https:') throw err.forbidden('only https URLs may be fetched');
  if (u.username || u.password) throw err.forbidden('URLs with embedded credentials are refused');
  const host = u.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    throw err.forbidden(`host ${host} is blocked`);
  }
  if (isPrivateIp(host)) throw err.forbidden(`host ${host} is a private/reserved address`);
  if (allowedDomains && allowedDomains.size > 0) {
    const ok = [...allowedDomains].some((d) => host === d || host.endsWith(`.${d}`));
    if (!ok) throw err.forbidden(`host ${host} is not in the source registry allowlist`);
  }
  return u;
}

export class RateLimiter {
  constructor({ perMinute = 120, now = () => Date.now() } = {}) {
    this.perMinute = perMinute;
    this.now = now;
    this.buckets = new Map();
  }
  check(key) {
    const t = this.now();
    const windowStart = t - 60_000;
    const hits = (this.buckets.get(key) || []).filter((x) => x > windowStart);
    if (hits.length >= this.perMinute) throw err.rateLimited();
    hits.push(t);
    this.buckets.set(key, hits);
  }
}

import { timingSafeEqual } from 'node:crypto';
export function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}
