// P03-04 security regression tests. No real network, no internal services:
// a fake socket-level transport records the pinned lookup the fetcher builds,
// and streaming/redirect/timeout behavior is exercised through the same code
// path production uses (requestOnce -> streaming body reader).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createFetcher } from '../src/research/fetcher.mjs';
import { assertSafeUrl, isPrivateIp } from '../src/core/security.mjs';
import { testEngine, seedTopicAndSource } from './helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function config(overrides = {}) {
  return {
    fetchTimeoutMs: 1000,
    fetchMaxBytes: 64 * 1024,
    fetchMaxRedirects: 5,
    ...overrides,
  };
}

function makeStreamBody(chunks, { chunkDelayMs = 0, neverEnd = false } = {}) {
  const state = { destroyed: false, pulls: 0, consumed: 0 };
  let index = 0;
  let wakeAbort = null;
  const body = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (state.destroyed) throw new Error('stream destroyed');
          state.pulls += 1;
          if (index < chunks.length) {
            if (chunkDelayMs) await sleep(chunkDelayMs);
            if (state.destroyed) throw new Error('stream destroyed');
            const raw = chunks[index];
            index += 1;
            const value = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            state.consumed += value.length;
            return { value, done: false };
          }
          if (neverEnd) {
            await new Promise((_, reject) => {
              wakeAbort = () => reject(new Error('stream destroyed'));
              if (state.destroyed) reject(new Error('stream destroyed'));
            });
            return { value: undefined, done: true };
          }
          return { value: undefined, done: true };
        },
        async return() { return { value: undefined, done: true }; },
      };
    },
  };
  return {
    body,
    state,
    destroy() {
      state.destroyed = true;
      if (wakeAbort) wakeAbort();
    },
  };
}

function makeResponse({
  status = 200,
  headers = {},
  chunks = ['ok'],
  remoteAddress = '93.184.216.34',
  bodyOptions = {},
} = {}) {
  const stream = makeStreamBody(chunks, bodyOptions);
  return {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    body: stream.body,
    remoteAddress,
    destroy: stream.destroy,
    state: stream.state,
  };
}

function makeRequestImpl(handler) {
  const calls = [];
  const requestImpl = async (url, options) => {
    calls.push({ url: url.href, lookup: options.lookup, headers: options.headers, signal: options.signal });
    return handler(url, options);
  };
  requestImpl.calls = calls;
  return requestImpl;
}

function runLookup(lookup, hostname, all = true) {
  return new Promise((resolve, reject) => {
    lookup(hostname, { all }, (error, addressOrList, family) => {
      if (error) reject(error);
      else if (all) resolve(addressOrList);
      else resolve({ address: addressOrList, family });
    });
  });
}

test('1. DNS rebinding: validated answer is pinned and cannot switch at connect time', async () => {
  let resolveCalls = 0;
  const answers = [['93.184.216.34'], ['10.0.0.7']];
  const resolveHost = async () => {
    resolveCalls += 1;
    return answers[Math.min(resolveCalls - 1, answers.length - 1)];
  };
  let seenByConnect = null;
  const requestImpl = makeRequestImpl(async (url, options) => {
    assert.equal(typeof options.lookup, 'function');
    seenByConnect = await runLookup(options.lookup, url.hostname, true);
    return makeResponse({ chunks: ['pinned'] });
  });
  const fetcher = createFetcher({ config: config(), requestImpl, resolveHost });
  const result = await fetcher.fetchText('https://rebind.example/page');
  assert.equal(result.ok, true);
  assert.equal(result.text, 'pinned');
  assert.equal(resolveCalls, 1, 'DNS is queried exactly once per hop');
  assert.equal(seenByConnect[0].address, '93.184.216.34');

  // Even though a fresh resolution now returns a private address, the lookup
  // passed to the socket still returns the previously validated answer.
  const pinnedAgain = await runLookup(requestImpl.calls[0].lookup, 'rebind.example', false);
  assert.equal(pinnedAgain.address, '93.184.216.34');
});

test('1b. DNS answering private is rejected before any connection attempt', async () => {
  const requestImpl = makeRequestImpl(() => makeResponse());
  const fetcher = createFetcher({
    config: config(),
    requestImpl,
    resolveHost: async () => ['10.0.0.5'],
  });
  await assert.rejects(fetcher.fetchText('https://internal.example/'), /private address/);
  assert.equal(requestImpl.calls.length, 0);
});

test('1c. connected remote address is verified against private ranges', async () => {
  const fetcher = createFetcher({
    config: config(),
    requestImpl: makeRequestImpl(() => makeResponse({ remoteAddress: '::ffff:127.0.0.1' })),
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(fetcher.fetchText('https://public.example/'), /private address/);
});

test('2. IPv4 private, loopback, link-local, reserved and legacy forms', () => {
  for (const ip of [
    '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1',
    '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1',
    '240.0.0.1', '255.255.255.255', '192.0.2.1', '198.51.100.1', '203.0.113.1',
    '198.18.0.1', '192.88.99.1',
    // non-canonical forms
    '2130706433', '0x7f000001', '0177.0.0.1', '127.1', '127.0.1', '0',
  ]) {
    assert.equal(isPrivateIp(ip), true, `${ip} must be treated as non-public`);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1',
    '100.63.255.255', '100.128.0.0', '192.169.0.1', '11.0.0.1']) {
    assert.equal(isPrivateIp(ip), false, `${ip} must be considered public`);
  }
  for (const url of [
    'https://2130706433/', 'https://0x7f000001/', 'https://0177.0.0.1/',
    'https://127.1/', 'https://0/', 'https://127.0.0.1./', 'https://localhost./',
  ]) {
    assert.throws(() => assertSafeUrl(url, { allowedDomains: null }), undefined, url);
  }
});

test('3. IPv6 loopback, unspecified, link-local, unique-local and reserved', () => {
  for (const ip of [
    '::1', '[::1]', '::', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12:3456::1',
    'ff02::1', 'fec0::1', '2001:db8::1', '64:ff9b::127.0.0.1', '2002:7f00:1::',
    '2001::1', '100::1', '3fff::1', '2001:2::1', '2001:10::1',
  ]) {
    assert.equal(isPrivateIp(ip), true, `${ip} must be treated as non-public`);
  }
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:80b::200e']) {
    assert.equal(isPrivateIp(ip), false, `${ip} must be considered public`);
  }
  for (const url of [
    'https://[::1]/', 'https://[::]/', 'https://[fe80::1]/', 'https://[fd00::1]/',
    'https://[2002:7f00:1::]/',
  ]) {
    assert.throws(() => assertSafeUrl(url, { allowedDomains: null }), undefined, url);
  }
});

test('4. IPv4-mapped and IPv4-compatible IPv6 are classified by embedded address', () => {
  for (const ip of [
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1',
    '::ffff:169.254.169.254', '::127.0.0.1', '::ffff:0:127.0.0.1',
  ]) {
    assert.equal(isPrivateIp(ip), true, `${ip} must be treated as non-public`);
  }
  assert.equal(isPrivateIp('::ffff:8.8.8.8'), false);
  assert.throws(() => assertSafeUrl('https://[::ffff:127.0.0.1]/', { allowedDomains: null }),
    /private|blocked/);
});

test('5. allowlist semantics: null=public, empty Set=deny all, non-empty=literal allowlist', async () => {
  assert.throws(() => assertSafeUrl('https://example.com/', { allowedDomains: new Set() }),
    /allowlist/);
  const requestImpl = makeRequestImpl(() => makeResponse());
  const denyAll = createFetcher({
    config: config(),
    requestImpl,
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(denyAll.fetchText('https://example.com/', { allowedDomains: new Set() }),
    /allowlist/);
  assert.equal(requestImpl.calls.length, 0, 'empty allowlist must reject before transport');

  const publicFetcher = createFetcher({
    config: config(),
    requestImpl: makeRequestImpl(() => makeResponse({ chunks: ['public ok'] })),
    resolveHost: async () => ['93.184.216.34'],
  });
  const res = await publicFetcher.fetchText('https://example.com/', { allowedDomains: null });
  assert.equal(res.text, 'public ok');

  assertSafeUrl('https://example.gov.sa/a', { allowedDomains: new Set(['example.gov.sa']) });
  assertSafeUrl('https://sub.example.gov.sa/a', { allowedDomains: new Set(['example.gov.sa']) });
  assert.throws(() => assertSafeUrl('https://evil-example.gov.sa/a',
    { allowedDomains: new Set(['example.gov.sa']) }), /allowlist/);
  assert.throws(() => assertSafeUrl('https://other.example/a',
    { allowedDomains: new Set(['example.gov.sa']) }), /allowlist/);

  // End-to-end: a registry whose entries are all disabled yields an empty
  // allowlist, which must deny fetching instead of allowing every domain.
  const disconnect = makeRequestImpl(() => makeResponse());
  const engine = await testEngine({ requestImpl: disconnect });
  const { topic, source } = await seedTopicAndSource(engine);
  const enabled = (await engine.repos.registry.list())[0];
  await engine.store.update('research_source_registry', enabled.id, { enabled: false });
  await assert.rejects(
    engine.discovery.ingestSource(source.id, { topicId: topic.id, actor: 't' }),
    /allowlist/);
  assert.equal(disconnect.calls.length, 0);
});

test('6. redirect to a domain outside the allowlist is refused', async () => {
  const requestImpl = makeRequestImpl(async () => makeResponse({
    status: 302, headers: { location: 'https://evil.example/landing' }, chunks: [],
  }));
  const fetcher = createFetcher({
    config: config(),
    requestImpl,
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(fetcher.fetchText('https://example.gov.sa/a',
    { allowedDomains: new Set(['example.gov.sa']) }), /allowlist/);
  assert.equal(requestImpl.calls.length, 1);
});

test('7. redirect to private IP / private DNS target is revalidated and refused', async () => {
  for (const target of ['https://127.0.0.1/', 'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/', 'https://[::ffff:127.0.0.1]/']) {
    const fetcher = createFetcher({
      config: config(),
      requestImpl: makeRequestImpl(async () => makeResponse({
        status: 301, headers: { location: target }, chunks: [],
      })),
      resolveHost: async () => ['93.184.216.34'],
    });
    await assert.rejects(fetcher.fetchText('https://example.org/start'), /private|blocked/, target);
  }

  let resolveCalls = 0;
  const requestImpl = makeRequestImpl(async (url) => {
    if (url.href === 'https://public.example/start') {
      return makeResponse({ status: 302, headers: { location: 'https://private.example/' }, chunks: [] });
    }
    return makeResponse({ chunks: ['should not connect'] });
  });
  const dnsFetcher = createFetcher({
    config: config(),
    requestImpl,
    resolveHost: async (host) => {
      resolveCalls += 1;
      return host === 'private.example' ? ['10.0.0.9'] : ['93.184.216.34'];
    },
  });
  await assert.rejects(dnsFetcher.fetchText('https://public.example/start'), /private address/);
  assert.equal(requestImpl.calls.length, 1, 'second hop must be blocked before transport');
  assert.equal(resolveCalls, 2, 'redirect hostname is resolved and validated again');
});

test('8. response larger than the byte limit is aborted mid-stream', async () => {
  let captured;
  const requestImpl = makeRequestImpl(() => {
    captured = makeResponse({ chunks: ['x'.repeat(10), 'y'.repeat(10), 'z'.repeat(10)] });
    return captured;
  });
  const fetcher = createFetcher({
    config: config({ fetchMaxBytes: 16 }),
    requestImpl,
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(fetcher.fetchText('https://example.com/big'), /exceeds 16 bytes/);
  assert.equal(captured.state.pulls, 2, 'reading stops immediately after crossing the limit');
  assert.equal(captured.state.destroyed, true);
});

test('9. slow stream: timeout stays active while reading the body', async () => {
  let captured;
  const started = Date.now();
  const requestImpl = makeRequestImpl(() => {
    captured = makeResponse({
      chunks: Array.from({ length: 50 }, () => 'a'),
      bodyOptions: { chunkDelayMs: 20 },
    });
    return captured;
  });
  const fetcher = createFetcher({
    config: config({ fetchTimeoutMs: 50, fetchMaxBytes: 1024 }),
    requestImpl,
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(fetcher.fetchText('https://example.com/slow'), /timeout/);
  assert.ok(Date.now() - started < 1000, 'must abort promptly after timeout');
  assert.equal(captured.state.destroyed, true);
  assert.ok(captured.state.pulls < 50, 'stream is not drained to completion');
});

test('10. response without Content-Length is counted while streaming', async () => {
  const headers = { 'content-type': 'text/plain' };
  const okFetcher = createFetcher({
    config: config({ fetchMaxBytes: 16 }),
    requestImpl: makeRequestImpl(() => makeResponse({ headers, chunks: ['12345'] })),
    resolveHost: async () => ['93.184.216.34'],
  });
  const ok = await okFetcher.fetchText('https://example.com/no-cl');
  assert.equal(ok.text, '12345');

  const bigFetcher = createFetcher({
    config: config({ fetchMaxBytes: 16 }),
    requestImpl: makeRequestImpl(() => makeResponse({ headers, chunks: ['1234567890', 'abcdefghij'] })),
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(bigFetcher.fetchText('https://example.com/no-cl'), /exceeds 16 bytes/);
});

test('11. timeout aborts a body stream that never ends', async () => {
  let captured;
  const requestImpl = makeRequestImpl(() => {
    captured = makeResponse({ chunks: [], bodyOptions: { neverEnd: true } });
    return captured;
  });
  const fetcher = createFetcher({
    config: config({ fetchTimeoutMs: 40, fetchMaxBytes: 1024 }),
    requestImpl,
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(fetcher.fetchText('https://example.com/endless'), /timeout/);
  assert.equal(captured.state.destroyed, true);
});

test('12. exceeding max redirects is refused', async () => {
  let n = 0;
  const requestImpl = makeRequestImpl(async (url) => {
    n += 1;
    return makeResponse({ status: 302, headers: { location: `https://example.org/hop-${n}` }, chunks: [] });
  });
  const fetcher = createFetcher({
    config: config({ fetchMaxRedirects: 2 }),
    requestImpl,
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(fetcher.fetchText('https://example.org/start'), /too many redirects/);
  assert.equal(requestImpl.calls.length, 3);
});

test('13. every redirect hop is validated again (protocol, credentials, DNS, allowlist)', async () => {
  // Successful allowlisted chain re-resolves each hostname.
  let resolveCalls = 0;
  const allowFetcher = createFetcher({
    config: config(),
    requestImpl: makeRequestImpl(async (url) => {
      if (url.href === 'https://example.gov.sa/a') {
        return makeResponse({ status: 307, headers: { location: 'https://sub.example.gov.sa/b' }, chunks: [] });
      }
      return makeResponse({ chunks: ['final'] });
    }),
    resolveHost: async () => { resolveCalls += 1; return ['93.184.216.34']; },
  });
  const final = await allowFetcher.fetchText('https://example.gov.sa/a',
    { allowedDomains: new Set(['example.gov.sa']) });
  assert.equal(final.finalUrl, 'https://sub.example.gov.sa/b');
  assert.equal(final.text, 'final');
  assert.equal(resolveCalls, 2);

  for (const location of [
    'http://example.gov.sa/downgrade',
    'https://user:pass@example.gov.sa/creds',
    'https://other.example/outside',
    'https://169.254.169.254/latest/meta-data/',
  ]) {
    const fetcher = createFetcher({
      config: config(),
      requestImpl: makeRequestImpl(async () => makeResponse({
        status: 302, headers: { location }, chunks: [],
      })),
      resolveHost: async () => ['93.184.216.34'],
    });
    await assert.rejects(fetcher.fetchText('https://example.gov.sa/start',
      { allowedDomains: new Set(['example.gov.sa']) }), undefined, location);
  }
});

test('14. size cap cannot be bypassed by Content-Length lies or compressed bodies', async () => {
  // Declared length smaller than the actual body.
  let lying;
  const lyingFetcher = createFetcher({
    config: config({ fetchMaxBytes: 16 }),
    requestImpl: makeRequestImpl(() => {
      lying = makeResponse({ headers: { 'content-length': '5' }, chunks: ['x'.repeat(100)] });
      return lying;
    }),
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(lyingFetcher.fetchText('https://example.com/lying'), /exceeds 16 bytes/);
  assert.equal(lying.state.pulls, 1);

  // Declared length above the cap: rejected before reading any body chunk.
  let declaredBig;
  const declaredBigFetcher = createFetcher({
    config: config({ fetchMaxBytes: 16 }),
    requestImpl: makeRequestImpl(() => {
      declaredBig = makeResponse({ headers: { 'content-length': '999999' }, chunks: ['x'] });
      return declaredBig;
    }),
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(declaredBigFetcher.fetchText('https://example.com/bigcl'), /exceeds 16 bytes/);
  assert.equal(declaredBig.state.pulls, 0);

  // Compressed body: inflate is bounded too.
  const gzipBig = gzipSync(Buffer.from('x'.repeat(500)));
  assert.ok(gzipBig.length < 64);
  let compressedBig;
  const gzipBigFetcher = createFetcher({
    config: config({ fetchMaxBytes: 32 }),
    requestImpl: makeRequestImpl(() => {
      compressedBig = makeResponse({
        headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' },
        chunks: [gzipBig],
      });
      return compressedBig;
    }),
    resolveHost: async () => ['93.184.216.34'],
  });
  await assert.rejects(gzipBigFetcher.fetchText('https://example.com/gzip-big'), /exceeds 32 bytes/);
  assert.equal(compressedBig.state.destroyed, true);

  const gzipSmall = createFetcher({
    config: config({ fetchMaxBytes: 64 }),
    requestImpl: makeRequestImpl(() => makeResponse({
      headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' },
      chunks: [gzipSync(Buffer.from('hello'))],
    })),
    resolveHost: async () => ['93.184.216.34'],
  });
  const decoded = await gzipSmall.fetchText('https://example.com/gzip-small');
  assert.equal(decoded.text, 'hello');
});

test('15. monitoring rejects internal destinations and still allows public publishers', async () => {
  const transport = makeRequestImpl((url) => {
    if (url.href === 'https://publisher.example/post') {
      return makeResponse({
        chunks: ['<html><body><a href="https://example.com/research/x/">reference</a></body></html>'],
      });
    }
    if (url.href === 'https://redirector.example/post') {
      return makeResponse({
        status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data/' }, chunks: [],
      });
    }
    throw new Error(`unexpected fetch ${url.href}`);
  });
  const ctx = await testEngine({
    requestImpl: transport,
    resolveHost: async (host) => (host === 'internal.example' ? ['10.0.0.5'] : ['93.184.216.34']),
  });

  for (const source of [
    'https://localhost/admin',
    'https://127.0.0.1/admin',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::ffff:127.0.0.1]/admin',
    'https://metadata.google.internal/',
    'https://intranet.local/',
  ]) {
    await assert.rejects(() => ctx.monitoring.register({
      source_url: source, target_url: 'https://example.com/research/x/',
    }, { actor: 'op' }), /blocked|private|invalid/, source);
  }

  // No fixed allowlist: any public publisher remains monitorable.
  const link = await ctx.monitoring.register({
    source_url: 'https://publisher.example/post',
    target_url: 'https://example.com/research/x/',
  }, { actor: 'op' });
  const checked = await ctx.monitoring.check(link.id, { actor: 'op' });
  assert.equal(checked.backlink.status, 'live');

  // DNS rebinding to a private target is refused at check time.
  const internal = await ctx.monitoring.register({
    source_url: 'https://internal.example/post',
    target_url: 'https://example.com/research/x/',
  }, { actor: 'op' });
  await assert.rejects(() => ctx.monitoring.check(internal.id, { actor: 'op' }), /private address/);

  // Redirect to cloud metadata is refused.
  const redirected = await ctx.monitoring.register({
    source_url: 'https://redirector.example/post',
    target_url: 'https://example.com/research/x/',
  }, { actor: 'op' });
  await assert.rejects(() => ctx.monitoring.check(redirected.id, { actor: 'op' }), /private|blocked/);
});
