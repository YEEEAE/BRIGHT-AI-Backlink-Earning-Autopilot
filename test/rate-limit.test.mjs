import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter, resolveClientIp } from '../src/core/rate-limit.mjs';
import { createMemoryAdapter } from '../src/core/db/memory-adapter.mjs';

test('concurrent requests respect one shared rate-limit bucket', async () => {
  const adapter = createMemoryAdapter();
  const limiter = createRateLimiter({ adapter, windowMs: 60_000, limits: { public: 10, tenant: 10, actor: 10 } });
  const outcomes = await Promise.all(Array.from({ length: 40 }, async () => {
    try { await limiter.checkPublic({ ip: '192.0.2.10' }); return 'allowed'; }
    catch (error) { assert.equal(error.code, 'RATE_LIMITED'); return 'limited'; }
  }));
  assert.equal(outcomes.filter((value) => value === 'allowed').length, 10);
  assert.equal(outcomes.filter((value) => value === 'limited').length, 30);
});

test('X-Forwarded-For cannot spoof a client unless the direct peer is trusted', () => {
  const untrusted = resolveClientIp({
    remoteAddress: '198.51.100.2', headers: { 'x-forwarded-for': '203.0.113.9' },
    trustedProxies: ['10.0.0.0/8'],
  });
  assert.equal(untrusted, '198.51.100.2');
  const trusted = resolveClientIp({
    remoteAddress: '10.0.0.2', headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.3' },
    trustedProxies: ['10.0.0.0/8'],
  });
  assert.equal(trusted, '203.0.113.9');
});
