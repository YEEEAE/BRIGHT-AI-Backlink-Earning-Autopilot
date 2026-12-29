// SSRF-safe URL validation, HTML escaping, rate limiting, digit normalization.
import { timingSafeEqual } from 'node:crypto';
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

function stripHostDecorations(host) {
  let h = String(host ?? '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const zone = h.indexOf('%');
  if (zone !== -1) h = h.slice(0, zone);
  return h.replace(/\.+$/, '');
}

function parseIpv4Part(part) {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
  if (/^\d+$/.test(part)) {
    if (part.length > 1 && part.startsWith('0')) {
      if (!/^0[0-7]+$/.test(part)) return null;
      return Number.parseInt(part, 8);
    }
    return Number.parseInt(part, 10);
  }
  return null;
}

// Parses canonical and legacy inet_aton forms (127.1, 2130706433, 0x7f000001,
// 0177.0.0.1, 127.0.0.1). Returns [a,b,c,d] or null.
export function parseIpv4(host) {
  const parts = stripHostDecorations(host).split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = parts.map(parseIpv4Part);
  if (nums.some((n) => n === null || !Number.isFinite(n) || n < 0)) return null;
  for (let i = 0; i < nums.length - 1; i += 1) {
    if (nums[i] > 255) return null;
  }
  const last = nums[nums.length - 1];
  const tailBytes = 4 - (nums.length - 1);
  if (last > 256 ** tailBytes - 1) return null;
  let value = nums.slice(0, -1).reduce((acc, n) => acc * 256 + n, 0);
  value = value * (256 ** tailBytes) + last;
  if (!Number.isFinite(value) || value < 0 || value > 0xffffffff) return null;
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
}

// Parses IPv6 (including brackets, zone ids and embedded IPv4 tails) into
// eight 16-bit groups or returns null.
export function parseIpv6(host) {
  let h = stripHostDecorations(host);
  if (!h.includes(':')) return null;
  if (h.includes('.')) {
    const lastColon = h.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIpv4(h.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    h = `${h.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s) => (s === '' ? [] : s.split(':'));
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  if (halves.length === 2 && head.length + tail.length >= 8) return null;
  const all = halves.length === 2
    ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
    : head;
  if (all.length !== 8) return null;
  const groups = [];
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

function isPrivateIpv4([a, b, c]) {
  return a === 0 // 0.0.0.0/8
    || a === 10 // 10.0.0.0/8
    || a === 127 // loopback
    || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64.0.0/10
    || (a === 169 && b === 254) // link-local incl. 169.254.169.254 metadata
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0) // 192.0.0.0/24 IETF protocol assignments
    || (a === 192 && b === 0 && c === 2) // 192.0.2.0/24 documentation
    || (a === 192 && b === 88 && c === 99) // 6to4 relay anycast
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19)) // benchmarking 198.18.0.0/15
    || (a === 198 && b === 51 && c === 100) // documentation
    || (a === 203 && b === 0 && c === 113) // documentation
    || a >= 224; // multicast (224/4) + reserved/broadcast (240/4)
}

function isPrivateIpv6(g) {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  if (g.every((x) => x === 0)) return true; // ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return true; // ::1
  }
  // IPv4-mapped ::ffff:0:0/96 — classify by the embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4([(g6 >> 8) & 255, g6 & 255, (g7 >> 8) & 255, g7 & 255]);
  }
  // IPv4-compatible ::/96 (deprecated) and IPv4-translated ::ffff:0:0:0/96.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff) return true;
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48.
  if (g0 === 0x0064 && g1 === 0xff9b) return true;
  // Discard-only 100::/64.
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Unique-local fc00::/7.
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 and deprecated site-local fec0::/10.
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8.
  if ((g0 & 0xff00) === 0xff00) return true;
  // 6to4 2002::/16 and Teredo 2001::/32 (tunnels are refused).
  if (g0 === 0x2002) return true;
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // Documentation 2001:db8::/32 and 3fff::/20.
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  if ((g0 & 0xfff0) === 0x3ff0) return true;
  // Benchmarking 2001:2::/48 and ORCHID 2001:10::/28 / 2001:20::/28.
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0) return true;
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return true;
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return true;
  // Public IPv6 is global unicast 2000::/3 only; everything else is reserved.
  if ((g0 & 0xe000) !== 0x2000) return true;
  return false;
}

export function isPrivateIp(host) {
  const h = stripHostDecorations(host);
  if (!h) return false;
  if (h.includes(':')) {
    const groups = parseIpv6(h);
    return groups ? isPrivateIpv6(groups) : true;
  }
  const v4 = parseIpv4(h);
  if (v4) return isPrivateIpv4(v4);
  return false;
}

const BLOCKED_HOSTS = new Set(['localhost', 'metadata.google.internal', 'metadata.goog', 'instance-data']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

function normalizeAllowlist(allowedDomains) {
  if (allowedDomains === null || allowedDomains === undefined) return null;
  const entries = allowedDomains instanceof Set
    ? [...allowedDomains]
    : Array.isArray(allowedDomains)
      ? allowedDomains
      : null;
  if (!entries) throw err.validation('allowedDomains must be a Set of domains or null');
  return new Set(entries
    .map((d) => String(d).trim().toLowerCase().replace(/\.+$/, ''))
    .filter(Boolean));
}

export function assertSafeUrl(rawUrl, { allowedDomains = null } = {}) {
  let u;
  try { u = new URL(rawUrl); } catch { throw err.validation('invalid URL'); }
  if (u.protocol !== 'https:') throw err.forbidden('only https URLs may be fetched');
  if (u.username || u.password) throw err.forbidden('URLs with embedded credentials are refused');
  const host = stripHostDecorations(u.hostname);
  if (!host) throw err.validation('invalid URL host');
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw err.forbidden(`host ${host} is blocked`);
  }
  if (isPrivateIp(host)) throw err.forbidden(`host ${host} is a private/reserved address`);
  const allowlist = normalizeAllowlist(allowedDomains);
  if (allowlist !== null) {
    if (allowlist.size === 0) {
      throw err.forbidden('source registry allowlist is empty; refusing all hosts');
    }
    const ok = [...allowlist].some((d) => host === d || host.endsWith(`.${d}`));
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

export function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}
