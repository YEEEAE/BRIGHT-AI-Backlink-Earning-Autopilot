// SSRF-hardened fetcher (spec §15): https only, registry allowlist, private/
// metadata IP refusal incl. DNS answers, per-redirect revalidation, content
// type + size + time limits, no JavaScript execution of fetched pages.
import { lookup } from 'node:dns/promises';
import { assertSafeUrl, isPrivateIp } from '../core/security.mjs';
import { err } from '../core/errors.mjs';

const ALLOWED_TYPES = ['text/html', 'text/plain', 'application/json', 'application/xhtml+xml'];

export function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replaceAll('&nbsp;', ' ').replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createFetcher({
  config,
  fetchImpl = globalThis.fetch,
  resolveHost = async (host) => (await lookup(host, { all: true })).map((r) => r.address),
} = {}) {
  async function assertHostResolvesPublic(host) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return; // literal checked in assertSafeUrl
    let addresses;
    try { addresses = await resolveHost(host); }
    catch { throw err.validation(`cannot resolve host ${host}`); }
    if (!addresses.length) throw err.validation(`cannot resolve host ${host}`);
    for (const address of addresses) {
      if (isPrivateIp(address)) {
        throw err.forbidden(`host ${host} resolves to private address ${address}`);
      }
    }
  }

  async function fetchText(rawUrl, { allowedDomains = null } = {}) {
    let url = assertSafeUrl(rawUrl, { allowedDomains });
    for (let hop = 0; hop <= config.fetchMaxRedirects; hop++) {
      await assertHostResolvesPublic(url.hostname);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.fetchTimeoutMs);
      let res;
      try {
        res = await fetchImpl(url.href, {
          redirect: 'manual',
          signal: controller.signal,
          headers: { 'user-agent': 'BacklinkEarningAutopilot/0.1', accept: ALLOWED_TYPES.join(',') },
        });
      } catch (e) {
        throw err.validation(`fetch failed for ${url.hostname}: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
      } finally { clearTimeout(timer); }

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location');
        if (!location) throw err.validation('redirect without location');
        // Every redirect target is revalidated from scratch (spec §15).
        url = assertSafeUrl(new URL(location, url).href, { allowedDomains });
        continue;
      }
      if (!res.ok) {
        return { ok: false, status: res.status, finalUrl: url.href, text: '', contentType: null };
      }
      const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_TYPES.includes(contentType)) {
        throw err.forbidden(`content type ${contentType || 'unknown'} is not allowed`);
      }
      const body = await res.text();
      if (Buffer.byteLength(body, 'utf8') > config.fetchMaxBytes) {
        throw err.forbidden(`response exceeds ${config.fetchMaxBytes} bytes`);
      }
      return {
        ok: true,
        status: res.status,
        finalUrl: url.href,
        contentType,
        text: contentType.includes('html') ? htmlToText(body) : body,
        html: contentType.includes('html') ? body : null,
      };
    }
    throw err.forbidden('too many redirects');
  }

  return { fetchText };
}
