// SSRF-hardened fetcher (spec §15, P03-04): https only, explicit allowlist
// semantics (null = public web allowed, empty Set = deny all), full IP
// classification, DNS answers pinned to the socket via a custom lookup,
// connected remote address verification, per-redirect revalidation, streaming
// body with a hard byte cap and a timeout that stays active through body read.
// No JavaScript execution of fetched pages.
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { assertSafeUrl, isPrivateIp } from '../core/security.mjs';
import { err } from '../core/errors.mjs';

const ALLOWED_TYPES = ['text/html', 'text/plain', 'application/json', 'application/xhtml+xml'];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REQUEST_HEADERS = {
  'user-agent': 'BacklinkEarningAutopilot/0.1',
  accept: ALLOWED_TYPES.join(','),
  'accept-encoding': 'identity',
};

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

function getHeader(headers, name) {
  if (!headers) return null;
  const key = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const v = headers.get(key);
    return v === undefined || v === null ? null : String(v);
  }
  if (headers instanceof Map) {
    const v = headers.get(key);
    return v === undefined || v === null ? null : String(v);
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === key) {
        return Array.isArray(v) ? v.join(', ') : (v === undefined || v === null ? null : String(v));
      }
    }
  }
  return null;
}

function parseContentLength(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

// Default Node 22 transport: node:https with an explicit lookup function so
// the socket connects only to the DNS answers this module already validated.
// The timeout is enforced by the caller's AbortSignal and response destroy().
function defaultRequest(url, { headers, signal, lookup: pinnedLookup }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = httpsRequest(url, {
      method: 'GET',
      headers,
      signal,
      lookup: pinnedLookup,
      servername: url.hostname.replace(/^\[|\]$/g, ''),
    }, (res) => {
      settled = true;
      res.on('error', () => {});
      resolve({
        status: res.statusCode,
        headers: res.headers,
        body: res,
        remoteAddress: res.socket?.remoteAddress ?? req.socket?.remoteAddress ?? null,
        destroy: () => {
          try { res.destroy(); } catch { /* already closed */ }
          try { req.destroy(); } catch { /* already closed */ }
        },
      });
    });
    req.on('error', (e) => { if (!settled) reject(e); });
    req.end();
  });
}

// Adapter for injected test doubles that expose the fetch() Response shape.
// It is never used for production traffic; the hardened default is node:https.
function adaptFetch(fetchImpl) {
  return async (url, { headers, signal }) => {
    const res = await fetchImpl(url.href, { redirect: 'manual', signal, headers });
    const headerObj = {};
    res.headers.forEach((value, key) => { headerObj[String(key).toLowerCase()] = value; });
    const reader = res.body ? res.body.getReader() : null;
    let finished = false;
    async function* chunks() {
      if (!reader) { finished = true; return; }
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) { finished = true; break; }
          if (value !== undefined) yield Buffer.from(value);
        }
      } finally {
        finished = true;
        try { reader.releaseLock(); } catch { /* stream already closed */ }
      }
    }
    return {
      status: res.status,
      headers: headerObj,
      body: chunks(),
      remoteAddress: null,
      destroy: () => {
        if (finished || !reader) return;
        try {
          const p = reader.cancel();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch { /* already closed */ }
      },
    };
  };
}

function createPinnedLookup(addresses) {
  const entries = addresses.map((address) => ({
    address: String(address).replace(/^\[|\]$/g, ''),
    family: isIP(String(address).replace(/^\[|\]$/g, '')) === 6 ? 6 : 4,
  }));
  return (hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof options === 'function') { cb = options; opts = {}; }
    if (typeof cb !== 'function') return;
    if (opts && opts.all) cb(null, entries);
    else cb(null, entries[0].address, entries[0].family);
  };
}

export function createFetcher({
  config,
  fetchImpl = null,
  requestImpl = null,
  allowTestFetchAdapter = false,
  resolveHost = async (host) => (await lookup(host, { all: true, verbatim: true })).map((r) => r.address),
} = {}) {
  if (fetchImpl && !requestImpl && !allowTestFetchAdapter) {
    // adaptFetch cannot pin the validated DNS answer to the socket or verify
    // the connected remote address; it is a test-only transport.
    throw err.forbidden('fetchImpl transport is test-only; production must use the hardened node:https path');
  }
  const transport = requestImpl
    ? (url, options) => requestImpl(url, options)
    : fetchImpl
      ? adaptFetch(fetchImpl)
      : defaultRequest;

  async function resolveAndValidateHost(hostname) {
    const host = String(hostname).replace(/^\[|\]$/g, '');
    if (isIP(host)) return null; // IP literal already validated by assertSafeUrl
    let addresses;
    try { addresses = await resolveHost(host); }
    catch { throw err.validation(`cannot resolve host ${host}`); }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw err.validation(`cannot resolve host ${host}`);
    }
    for (const address of addresses) {
      const clean = String(address).replace(/^\[|\]$/g, '');
      if (!isIP(clean)) throw err.validation(`host ${host} resolved to an invalid address`);
      if (isPrivateIp(clean)) {
        throw err.forbidden(`host ${host} resolves to private address ${clean}`);
      }
    }
    return addresses;
  }

  async function readBoundedBody(response, controller, abortPromise, timeoutError) {
    const maxBytes = config.fetchMaxBytes;
    const declared = parseContentLength(getHeader(response.headers, 'content-length'));
    if (declared !== null && declared > maxBytes) {
      response.destroy?.();
      throw err.forbidden(`response exceeds ${maxBytes} bytes`);
    }
    const encoding = (getHeader(response.headers, 'content-encoding') || '').trim().toLowerCase();
    let stream = response.body;
    let decoder = null;
    if (encoding && encoding !== 'identity') {
      if (encoding === 'gzip' || encoding === 'x-gzip') decoder = createGunzip();
      else if (encoding === 'deflate') decoder = createInflate();
      else if (encoding === 'br') decoder = createBrotliDecompress();
      else {
        response.destroy?.();
        throw err.forbidden(`content encoding ${encoding} is not allowed`);
      }
      const source = Readable.from(stream);
      source.on('error', () => {});
      decoder.on('error', () => {});
      source.pipe(decoder);
      stream = decoder;
    }
    const iterator = stream[Symbol.asyncIterator]();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        if (controller.signal.aborted) throw timeoutError();
        const { value, done } = await Promise.race([iterator.next(), abortPromise]);
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          response.destroy?.();
          throw err.forbidden(`response exceeds ${maxBytes} bytes`);
        }
        chunks.push(buf);
      }
    } catch (e) {
      if (decoder) decoder.destroy();
      response.destroy?.();
      throw e;
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }

  async function requestOnce(url) {
    const controller = new AbortController();
    let timedOut = false;
    let response = null;
    const timeoutError = () => err.validation(`fetch timeout after ${config.fetchTimeoutMs}ms`);
    let rejectAbort;
    const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
    abortPromise.catch(() => {});
    const onAbort = () => rejectAbort(timeoutError());
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      onAbort();
      try { response?.destroy?.(); } catch { /* already closed */ }
    }, config.fetchTimeoutMs);

    try {
      const addresses = await Promise.race([
        resolveAndValidateHost(url.hostname),
        abortPromise,
      ]);
      const lookupFn = addresses ? createPinnedLookup(addresses) : undefined;
      const transportPromise = transport(url, {
        headers: REQUEST_HEADERS,
        signal: controller.signal,
        lookup: lookupFn,
      }).then((res) => {
        if (timedOut) res?.destroy?.();
        return res;
      });
      response = await Promise.race([transportPromise, abortPromise]);
      if (timedOut || controller.signal.aborted) throw timeoutError();

      if (response.remoteAddress && isPrivateIp(response.remoteAddress)) {
        throw err.forbidden(`connection to private address ${response.remoteAddress} refused`);
      }
      const status = Number(response.status);
      if (REDIRECT_STATUSES.has(status)) {
        return { redirect: { status, location: getHeader(response.headers, 'location') } };
      }
      if (!Number.isFinite(status) || status < 200 || status >= 300) {
        return {
          response: { ok: false, status, finalUrl: url.href, text: '', contentType: null },
        };
      }
      const contentType = (getHeader(response.headers, 'content-type') || '')
        .split(';')[0].trim().toLowerCase();
      if (!ALLOWED_TYPES.includes(contentType)) {
        throw err.forbidden(`content type ${contentType || 'unknown'} is not allowed`);
      }
      const body = await readBoundedBody(response, controller, abortPromise, timeoutError);
      return {
        response: {
          ok: true,
          status,
          finalUrl: url.href,
          contentType,
          text: contentType.includes('html') ? htmlToText(body) : body,
          html: contentType.includes('html') ? body : null,
        },
      };
    } catch (e) {
      if (timedOut) throw timeoutError();
      throw e;
    } finally {
      clearTimeout(timer);
      try { response?.destroy?.(); } catch { /* already closed */ }
    }
  }

  async function fetchText(rawUrl, { allowedDomains = null } = {}) {
    let url = assertSafeUrl(rawUrl, { allowedDomains });
    let redirects = 0;
    while (true) {
      const outcome = await requestOnce(url);
      if (outcome.redirect) {
        if (!outcome.redirect.location) throw err.validation('redirect without location');
        if (redirects >= config.fetchMaxRedirects) throw err.forbidden('too many redirects');
        let nextHref;
        try {
          nextHref = new URL(outcome.redirect.location, url.href).href;
        } catch {
          throw err.validation('redirect has invalid location');
        }
        // Every redirect target is revalidated from scratch (protocol, host,
        // IP literal, allowlist) and re-resolved/pinned on the next hop.
        url = assertSafeUrl(nextHref, { allowedDomains });
        redirects += 1;
        continue;
      }
      return outcome.response;
    }
  }

  return { fetchText };
}
