// Backlink Monitoring: verify acquired links are live, classify rel
// (dofollow/nofollow/sponsored/ugc), capture anchor text, and detect loss or
// change between checks. Fetching goes through the SSRF-hardened fetcher;
// checks are append-only history.
import { err } from '../core/errors.mjs';
import { httpsUrl } from '../core/schema.mjs';
import { assertSafeUrl } from '../core/security.mjs';

export function parseAnchors(html, baseUrl) {
  const anchors = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html))) !== null) {
    const attrs = m[1];
    const href = attrs.match(/href\s*=\s*"([^"]*)"|href\s*=\s*'([^']*)'/i);
    if (!href) continue;
    const rel = (attrs.match(/rel\s*=\s*"([^"]*)"|rel\s*=\s*'([^']*)'/i) || []).slice(1).find(Boolean) || '';
    let absolute;
    try { absolute = new URL(href[1] || href[2], baseUrl).href; } catch { continue; }
    anchors.push({
      href: absolute,
      rel: rel.toLowerCase().split(/\s+/).filter(Boolean),
      anchor_text: m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    });
  }
  return anchors;
}

export function classifyRel(relTokens) {
  if (relTokens.includes('sponsored')) return 'sponsored';
  if (relTokens.includes('ugc')) return 'ugc';
  if (relTokens.includes('nofollow')) return 'nofollow';
  return 'dofollow';
}

function sameTarget(href, targetUrl) {
  try {
    const a = new URL(href); const b = new URL(targetUrl);
    const norm = (u) => `${u.protocol}//${u.hostname.toLowerCase()}${u.pathname.replace(/\/$/, '') || '/'}`;
    return norm(a) === norm(b);
  } catch { return false; }
}

export function createMonitoringService({ store, fetcher, audit, onVerified = null }) {
  async function register(input, { actor }) {
    const source = httpsUrl(String(input?.source_url || ''), 'source_url');
    // Reject localhost/private/reserved literal destinations at registration;
    // DNS answers are re-validated and pinned on every actual fetch.
    assertSafeUrl(source.href, { allowedDomains: null });
    const target = httpsUrl(String(input?.target_url || ''), 'target_url');
    const row = await store.insert('backlinks', {
      opportunity_id: input.opportunity_id || null,
      source_url: source.href, target_url: target.href,
      source_domain: source.hostname.toLowerCase(),
      expected_anchor: input.expected_anchor || null,
      status: 'unchecked', rel_type: null, anchor_text: null,
      first_seen_at: null, last_checked_at: null, lost_at: null,
    });
    await audit('backlink', row.id, 'register', actor, 'ok', { source_domain: row.source_domain });
    return row;
  }

  async function check(id, { actor }) {
    const link = await store.get('backlinks', id);
    if (!link) throw err.notFound('backlink');
    // Monitoring policy: any public publisher host is allowed (null allowlist),
    // while private/loopback/link-local/metadata destinations stay blocked.
    const fetched = await fetcher.fetchText(link.source_url, { allowedDomains: null });
    const now = new Date().toISOString();
    let result;
    if (!fetched.ok || !fetched.html) {
      result = { status: 'source_unavailable', rel_type: null, anchor_text: null, http_status: fetched.status };
    } else {
      const match = parseAnchors(fetched.html, fetched.finalUrl)
        .find((a) => sameTarget(a.href, link.target_url));
      result = match
        ? { status: 'live', rel_type: classifyRel(match.rel), anchor_text: match.anchor_text, http_status: fetched.status }
        : { status: 'lost', rel_type: null, anchor_text: null, http_status: fetched.status };
    }
    const previous = (await store.select('backlink_checks', {
      where: [['backlink_id', 'eq', id]],
      orderBy: [['created_at', 'desc']], limit: 1,
    }))[0];
    const changes = [];
    if (previous) {
      if (previous.status !== result.status) changes.push(`status ${previous.status} -> ${result.status}`);
      if (previous.rel_type && result.rel_type && previous.rel_type !== result.rel_type) {
        changes.push(`rel ${previous.rel_type} -> ${result.rel_type}`);
      }
      if (previous.anchor_text && result.anchor_text && previous.anchor_text !== result.anchor_text) {
        changes.push('anchor text changed');
      }
    }
    const checkRow = await store.insert('backlink_checks', {
      backlink_id: id, ...result, changes, checked_by: actor,
    });
    const updated = await store.update('backlinks', id, {
      status: result.status, rel_type: result.rel_type, anchor_text: result.anchor_text,
      last_checked_at: now,
      first_seen_at: link.first_seen_at || (result.status === 'live' ? now : null),
      lost_at: result.status === 'lost' ? (link.lost_at || now) : null,
    });
    await audit('backlink', id, 'check', actor, result.status, { changes });
    const outcome = { backlink: updated, check: checkRow, changes };
    if (result.status === 'live' && typeof onVerified === 'function') {
      try { await onVerified(outcome); } catch { /* enrichment must not break monitoring */ }
    }
    return outcome;
  }

  return {
    register, check,
    byId: (id) => store.get('backlinks', id),
    list: ({ status = null } = {}) => store.select('backlinks', {
      where: status ? [['status', 'eq', status]] : [],
      orderBy: [['created_at', 'asc']],
    }),
    history: (id) => store.select('backlink_checks', {
      where: [['backlink_id', 'eq', id]], orderBy: [['created_at', 'asc']],
    }),
    async summary() {
      const groups = await store.countGroups('backlinks', { columns: ['status', 'rel_type'] });
      const total = groups.reduce((sum, g) => sum + g.count, 0);
      const byStatus = (s) => groups.filter((g) => g.status === s).reduce((sum, g) => sum + g.count, 0);
      const byRel = (r) => groups.filter((g) => g.rel_type === r).reduce((sum, g) => sum + g.count, 0);
      return {
        total,
        live: byStatus('live'),
        lost: byStatus('lost'),
        source_unavailable: byStatus('source_unavailable'),
        unchecked: byStatus('unchecked'),
        dofollow: byRel('dofollow'),
        nofollow: byRel('nofollow'),
      };
    },
  };
}
