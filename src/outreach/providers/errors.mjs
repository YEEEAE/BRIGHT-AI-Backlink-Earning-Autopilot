// P09 provider-independent error taxonomy. Adapters normalize their vendor
// errors into one of these classes; the delivery pipeline maps each class to
// a retry/suppress/delivery_unknown decision.
export const PROVIDER_ERROR_CLASSES = Object.freeze([
  'permanent_rejection',
  'rate_limited',
  'temporary_unavailable',
  'authentication_failure',
  'recipient_invalid',
  'ambiguous_delivery',
  'provider_disabled',
]);

export class ProviderError extends Error {
  constructor(errorClass, message, { retryAfterMs = null, providerMessageId = null, cause = null } = {}) {
    super(message || errorClass);
    if (!PROVIDER_ERROR_CLASSES.includes(errorClass)) {
      throw new Error(`unknown provider error class ${errorClass}`);
    }
    this.name = 'ProviderError';
    this.errorClass = errorClass;
    this.code = `PROVIDER_${errorClass.toUpperCase()}`;
    this.retryAfterMs = retryAfterMs;
    this.providerMessageId = providerMessageId;
    this.cause = cause;
  }
}

export function classifyProviderError(error) {
  if (error instanceof ProviderError) return error;
  const name = String(error?.name || '');
  const code = String(error?.code || '').toLowerCase();
  if (name === 'ProviderError' || PROVIDER_ERROR_CLASSES.includes(error?.errorClass)) {
    return new ProviderError(error.errorClass, error.message, {
      retryAfterMs: error.retryAfterMs ?? null,
      providerMessageId: error.providerMessageId ?? null,
    });
  }
  if (/(rate.?limit|429|too many requests)/i.test(`${code} ${error?.message || ''}`)) {
    return new ProviderError('rate_limited', String(error?.message || 'rate limited'));
  }
  if (/(auth|401|403|credential|api.?key)/i.test(`${code} ${error?.message || ''}`)) {
    return new ProviderError('authentication_failure', String(error?.message || 'authentication failure'));
  }
  if (/(timeout|timed out|aborted|socket hang up|econnreset|etimedout)/i.test(`${code} ${error?.message || ''}`)) {
    // A timeout after the provider may have accepted the request is ambiguous
    // by definition: never blindly resend.
    return new ProviderError('ambiguous_delivery', String(error?.message || 'ambiguous delivery after timeout'));
  }
  if (/(invalid|bounce|unknown recipient|mailbox)/i.test(`${code} ${error?.message || ''}`)) {
    return new ProviderError('recipient_invalid', String(error?.message || 'recipient invalid'));
  }
  if (/(disabled)/i.test(`${code} ${error?.message || ''}`)) {
    return new ProviderError('provider_disabled', String(error?.message || 'provider disabled'));
  }
  return new ProviderError('temporary_unavailable', String(error?.message || 'provider temporarily unavailable'));
}
