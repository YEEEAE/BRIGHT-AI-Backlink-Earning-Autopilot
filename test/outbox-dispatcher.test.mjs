import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOutboxDispatcher } from '../src/worker/outbox-dispatcher.mjs';
import { testEngine } from './helpers.mjs';

function event(key, type = 'brightai.research_article.publish') {
  return {
    event_type: type, aggregate_type: 'research_article', aggregate_id: 'synthetic-article',
    idempotency_key: key, payload: { article_id: 'synthetic-article' }, actor: 'test-operator',
  };
}

test('concurrent enqueue keeps one stable idempotency record', async (t) => {
  const ctx = await testEngine();
  t.after(() => ctx.platform.close());
  const results = await Promise.all(Array.from({ length: 8 }, () => ctx.outbox.enqueue(event('stable-key'))));
  assert.equal(new Set(results.map((row) => row.event.id)).size, 1);
  assert.equal(results.filter((row) => !row.deduplicated).length, 1);
  assert.equal((await ctx.outbox.list()).length, 1);
});

test('concurrent dispatchers never claim the same outbox event', async (t) => {
  const ctx = await testEngine();
  t.after(() => ctx.platform.close());
  await ctx.outbox.enqueue(event('claim-key', 'local.test.enabled'));
  const dispatcher = createOutboxDispatcher({
    platform: ctx.platform,
    handlers: { 'local.test.enabled': { enabled: () => true, handle: async () => ({ ok: true }) } },
  });
  const tenantCtx = await ctx.platform.tenant(ctx.tenant.id);
  const claims = await Promise.all([
    dispatcher.claimNext(tenantCtx, 'dispatcher-a'),
    dispatcher.claimNext(tenantCtx, 'dispatcher-b'),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(new Set(claims.filter(Boolean).map((row) => row.id)).size, 1);
});

test('external integrations remain disabled even with credentials and feature flag', async (t) => {
  const ctx = await testEngine();
  t.after(() => ctx.platform.close());
  await ctx.outbox.enqueue(event('disabled-key'));
  const dispatcher = createOutboxDispatcher({
    platform: ctx.platform,
    config: {
      brightAiPublishEnabled: true,
      brightAiBaseUrl: 'https://example.invalid',
      brightAiApiKey: 'synthetic-test-secret',
    },
  });
  // The built-in handler cannot be enabled before the integration phase.
  assert.equal(dispatcher.isSupported('brightai.research_article.publish'), false);
  assert.equal(await dispatcher.runOnce('disabled-dispatcher'), null);
  const [stored] = await ctx.outbox.list();
  assert.equal(stored.status, 'pending');
  assert.equal(stored.attempts, 0);
});
