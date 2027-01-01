// P09 provider adapter resolution.
// No real email vendor is selected or purchased by the platform. Sending is
// disabled unless the owner explicitly configures a provider id AND injects a
// matching adapter (declaring the same provider identity) AND sets
// AUTOPILOT_OUTREACH_SENDING_ENABLED=true.
// There is no synchronous bypass: every approved delivery goes through the
// transactional outbox worker, and no adapter ships enabled by default.
import { err } from '../../core/errors.mjs';
import { ProviderError } from './errors.mjs';

export function createDisabledSender() {
  return {
    provider: 'disabled',
    enabled: false,
    async send() {
      throw new ProviderError('provider_disabled', 'no approved outreach sender adapter is configured');
    },
  };
}

export function resolveSender({ config = {}, injected = null } = {}) {
  const disabled = createDisabledSender();
  if (!injected) {
    return {
      sender: disabled,
      provider: 'disabled',
      enabled: false,
      reason: 'no approved sender adapter wired',
    };
  }
  if (typeof injected.send !== 'function') {
    return {
      sender: disabled,
      provider: 'disabled',
      enabled: false,
      reason: 'injected sender does not implement send(message, options)',
    };
  }
  const configuredProvider = typeof config.outreachProvider === 'string'
    ? config.outreachProvider.trim().toLowerCase() : '';
  const adapterProvider = typeof injected.provider === 'string'
    ? injected.provider.trim().toLowerCase() : '';
  if (!adapterProvider) {
    return {
      sender: disabled,
      provider: 'disabled',
      enabled: false,
      reason: 'injected sender must declare a provider id matching AUTOPILOT_OUTREACH_PROVIDER',
    };
  }
  if (!configuredProvider) {
    return {
      sender: disabled,
      provider: 'disabled',
      enabled: false,
      reason: 'AUTOPILOT_OUTREACH_PROVIDER is not configured with an approved adapter id',
    };
  }
  if (configuredProvider !== adapterProvider) {
    return {
      sender: disabled,
      provider: 'disabled',
      enabled: false,
      reason: `configured provider ${configuredProvider} does not match wired adapter ${adapterProvider}`,
    };
  }
  if (!config.outreachSendingEnabled) {
    return {
      sender: disabled,
      provider: adapterProvider,
      enabled: false,
      reason: 'AUTOPILOT_OUTREACH_SENDING_ENABLED is false',
    };
  }
  return {
    sender: injected,
    provider: adapterProvider,
    enabled: true,
    reason: null,
  };
}

export function assertSendingEnabled(resolved) {
  if (!resolved?.enabled || !resolved.sender) {
    throw err.disabled(
      `outreach sending is disabled: ${resolved?.reason || 'no approved sender adapter'}; `
      + 'messages remain draft/approved and nothing is sent',
    );
  }
  return resolved.sender;
}
