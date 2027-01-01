// P09 test-only provider adapter. It never opens a network connection and is
// only usable when explicitly injected by the composition root together with
// AUTOPILOT_OUTREACH_PROVIDER=fake. Automated tests and local development use
// this adapter against reserved example domains.
import { ProviderError } from './errors.mjs';

export function createFakeSender({
  provider = 'fake',
  failOnce = null,
  failWith = null,
  ambiguousOnce = false,
  now = () => new Date(),
} = {}) {
  const sent = [];
  const byIdempotency = new Map();
  let callCount = 0;
  let ambiguousPending = Boolean(ambiguousOnce);
  let failOnceClass = failOnce;

  async function send(message, options = {}) {
    callCount += 1;
    if (!options.idempotency_key) {
      throw new ProviderError('permanent_rejection', 'idempotency_key is required by the sender contract');
    }
    if (byIdempotency.has(options.idempotency_key)) {
      // Provider-side idempotency: duplicate calls return the original result
      // and never deliver a second message.
      const prior = byIdempotency.get(options.idempotency_key);
      return { ...prior, idempotent_replay: true };
    }
    if (ambiguousPending) {
      ambiguousPending = false;
      throw new ProviderError('ambiguous_delivery', 'simulated ambiguous delivery after timeout');
    }
    if (failOnceClass) {
      const cls = failOnceClass;
      failOnceClass = null;
      throw new ProviderError(cls, `simulated ${cls}`);
    }
    if (failWith) {
      throw new ProviderError(failWith, `simulated persistent ${failWith}`);
    }
    const providerMessageId = `fake-${options.idempotency_key.slice(0, 24)}-${callCount}`;
    const response = {
      provider,
      provider_message_id: providerMessageId,
      accepted_at: now().toISOString(),
      delivery_state: 'accepted',
      idempotency_supported: true,
    };
    byIdempotency.set(options.idempotency_key, response);
    sent.push({
      message_id: options.message_id || null,
      recipient_hash: options.recipient_hash || null,
      correlation_id: options.correlation_id || null,
      subject: message.subject,
      body: message.body,
    });
    return response;
  }

  return {
    provider,
    send,
    sent,
    get callCount() { return callCount; },
    setFailOnce(cls) { failOnceClass = cls; },
    setAmbiguousOnce() { ambiguousPending = true; },
  };
}

export const FAKE_SENDER_PROVIDER = 'fake';
