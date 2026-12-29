// BRIGHT AI integration client: the ONLY coupling to BRIGHT AI. Independent
// API over HTTPS with bearer key from env; disabled (fail-closed) until base
// URL + key are configured. No assumption the remote API exists or works —
// callers must handle FEATURE_DISABLED and HTTP errors. The key is never
// logged or included in error messages.
import { err } from '../core/errors.mjs';
import { createHash } from 'node:crypto';
import { stableStringify } from '../core/outbox.mjs';

export function createBrightAiClient({ config, fetchImpl = globalThis.fetch }) {
  const enabled = () => Boolean(config.brightAiBaseUrl && config.brightAiApiKey);

  // Stable idempotency key: callers (the outbox dispatcher) pass the event's
  // stable key so retries reuse it. When a caller omits it, the key is derived
  // deterministically from the payload instead of a fresh UUID per attempt.
  function stableIdempotencyKey(body) {
    return createHash('sha256').update(stableStringify(body ?? {})).digest('hex');
  }

  async function request(method, path, body = null, { idempotencyKey = null } = {}) {
    if (!enabled()) {
      throw err.disabled('BRIGHT AI integration is not configured '
        + '(set BRIGHT_AI_API_BASE_URL and BRIGHT_AI_API_KEY); nothing was sent');
    }
    const base = config.brightAiBaseUrl.replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.brightAiTimeoutMs);
    const headers = {
      authorization: `Bearer ${config.brightAiApiKey}`,
      'content-type': 'application/json',
    };
    if (method !== 'GET') {
      headers['idempotency-key'] = idempotencyKey || stableIdempotencyKey(body);
    }
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        signal: controller.signal,
        headers,
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw err.validation(`BRIGHT AI API unreachable: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
    } finally { clearTimeout(timer); }
    if (!res.ok) throw err.validation(`BRIGHT AI API returned HTTP ${res.status} for ${method} ${path}`);
    const text = await res.text();
    try { return text ? JSON.parse(text) : null; } catch { return { raw: text }; }
  }

  return {
    isEnabled: enabled,
    healthy: () => request('GET', '/health'),
    health: () => request('GET', '/health'),
    listProducts: () => request('GET', '/products'),
    // Publish an approved research article to the host site. The outbox
    // dispatcher passes the event's stable idempotency key so retries are
    // deduplicated by the consumer. Remote acceptance is not assumed; the
    // default outbox handler stays disabled until the integration phase.
    publishResearchArticle: (article, { idempotencyKey = null } = {}) => request('POST', '/research/articles', {
      slug: article.slug, title: article.title, description: article.description,
      content_html: article.content_html, canonical_url: article.canonical_url,
      language: article.language, seo: article.seo,
    }, { idempotencyKey }),
    notifyBacklinkWon: (backlink, { idempotencyKey = null } = {}) => request('POST', '/backlinks/won', {
      source_url: backlink.source_url, target_url: backlink.target_url,
      anchor_text: backlink.anchor_text, rel_type: backlink.rel_type,
    }, { idempotencyKey }),
    stableIdempotencyKey,
  };
}
