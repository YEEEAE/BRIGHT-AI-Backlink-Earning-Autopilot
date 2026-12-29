// BRIGHT AI integration client: the ONLY coupling to BRIGHT AI. Independent
// API over HTTPS with bearer key from env; disabled (fail-closed) until base
// URL + key are configured. No assumption the remote API exists or works —
// callers must handle FEATURE_DISABLED and HTTP errors. The key is never
// logged or included in error messages.
import { err } from '../core/errors.mjs';
import { randomUUID } from 'node:crypto';

export function createBrightAiClient({ config, fetchImpl = globalThis.fetch }) {
  const enabled = () => Boolean(config.brightAiBaseUrl && config.brightAiApiKey);

  async function request(method, path, body = null) {
    if (!enabled()) {
      throw err.disabled('BRIGHT AI integration is not configured '
        + '(set BRIGHT_AI_API_BASE_URL and BRIGHT_AI_API_KEY); nothing was sent');
    }
    const base = config.brightAiBaseUrl.replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.brightAiTimeoutMs);
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${config.brightAiApiKey}`,
          'content-type': 'application/json',
          ...(method !== 'GET' ? { 'idempotency-key': randomUUID() } : {}),
        },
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
    health: () => request('GET', '/health'),
    listProducts: () => request('GET', '/products'),
    // Publish an approved research article to the host site. Payload is the
    // article record produced locally; remote acceptance is not assumed.
    publishResearchArticle: (article) => request('POST', '/research/articles', {
      slug: article.slug, title: article.title, description: article.description,
      content_html: article.content_html, canonical_url: article.canonical_url,
      language: article.language, seo: article.seo,
    }),
    notifyBacklinkWon: (backlink) => request('POST', '/backlinks/won', {
      source_url: backlink.source_url, target_url: backlink.target_url,
      anchor_text: backlink.anchor_text, rel_type: backlink.rel_type,
    }),
  };
}
