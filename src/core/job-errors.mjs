// Error classification for background work (P05-03). Permanent failures are
// dead-lettered immediately; transient failures retry with backoff until the
// attempt budget is spent; lease loss is never retryable by the stale worker.
import { ResearchError } from './errors.mjs';

export const ERROR_CATEGORIES = Object.freeze({
  RETRYABLE: 'retryable',
  PERMANENT: 'permanent',
  PAYLOAD_INVALID: 'payload_invalid',
  RESOURCE_MISSING: 'resource_missing',
  PERMISSION_DENIED: 'permission_denied',
  EXTERNAL_SERVICE: 'external_service',
  LEASE_LOST: 'lease_lost',
});

export class RetryableJobError extends ResearchError {
  constructor(message, { code = 'RETRYABLE', retryAfterMs = null } = {}) {
    super(code, message, 503);
    this.name = 'RetryableJobError';
    this.retryable = true;
    this.category = ERROR_CATEGORIES.RETRYABLE;
    this.retryAfterMs = retryAfterMs;
  }
}

export class PermanentJobError extends ResearchError {
  constructor(message, { code = 'PERMANENT', category = ERROR_CATEGORIES.PERMANENT } = {}) {
    super(code, message, 422);
    this.name = 'PermanentJobError';
    this.retryable = false;
    this.category = category;
  }
}

export class PayloadInvalidError extends PermanentJobError {
  constructor(message) {
    super(message, { code: 'PAYLOAD_INVALID', category: ERROR_CATEGORIES.PAYLOAD_INVALID });
    this.name = 'PayloadInvalidError';
  }
}

export class ResourceMissingError extends PermanentJobError {
  constructor(message) {
    super(message, { code: 'RESOURCE_NOT_FOUND', category: ERROR_CATEGORIES.RESOURCE_MISSING });
    this.name = 'ResourceMissingError';
  }
}

export class PermissionDeniedError extends PermanentJobError {
  constructor(message) {
    super(message, { code: 'PERMISSION_DENIED', category: ERROR_CATEGORIES.PERMISSION_DENIED });
    this.name = 'PermissionDeniedError';
  }
}

export class ExternalServiceError extends RetryableJobError {
  constructor(message, { code = 'EXTERNAL_SERVICE_ERROR', retryAfterMs = null } = {}) {
    super(message, { code, retryAfterMs });
    this.name = 'ExternalServiceError';
    this.category = ERROR_CATEGORIES.EXTERNAL_SERVICE;
  }
}

export class LeaseLostError extends PermanentJobError {
  constructor(message = 'job lease is no longer owned by this worker') {
    super(message, { code: 'LEASE_LOST', category: ERROR_CATEGORIES.LEASE_LOST });
    this.name = 'LeaseLostError';
  }
}

const PERMANENT_CODES = new Set([
  'VALIDATION_ERROR', 'NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED', 'FEATURE_DISABLED',
  'CONFLICT', 'LEASE_LOST', 'PAYLOAD_INVALID', 'PAYLOAD_VERSION_UNSUPPORTED',
  'RESOURCE_NOT_FOUND', 'PERMISSION_DENIED', 'UNSUPPORTED_EVENT_TYPE', 'BLOCKED',
]);

const TRANSIENT_NODE_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
  'EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'EAGAIN', 'EBUSY',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  // PostgreSQL transient failures (deadlock / serialization / too many
  // connections / admin shutdown / cannot connect now).
  '40001', '40P01', '53300', '57P01', '57P02', '57P03', '08000', '08003', '08006',
]);

const TRANSIENT_MESSAGE = [
  /fetch timeout/i,
  /cannot resolve host/i,
  /timed out/i,
  /timeout/i,
  /network/i,
  /socket hang up/i,
  /temporarily unavailable/i,
  /rate.?limit/i,
  /returned (?:HTTP )?(?:429|500|502|503|504)\b/i,
];

export function errorCodeOf(error) {
  if (!error) return null;
  if (typeof error.code === 'string' && error.code) return error.code;
  if (typeof error.name === 'string' && error.name) return error.name;
  return null;
}

export function classifyJobError(error) {
  if (error instanceof RetryableJobError) {
    return {
      retryable: true,
      category: error.category,
      code: error.code,
      message: error.message,
    };
  }
  if (error instanceof PermanentJobError) {
    return {
      retryable: false,
      category: error.category,
      code: error.code,
      message: error.message,
    };
  }
  const code = errorCodeOf(error);
  const message = String(error?.message || error || 'unknown error');
  // Transient transport messages win over the generic VALIDATION_ERROR code
  // used by the fetcher for timeouts/DNS failures.
  if (code && TRANSIENT_NODE_CODES.has(code)) {
    return {
      retryable: true, category: ERROR_CATEGORIES.EXTERNAL_SERVICE, code, message,
    };
  }
  if (TRANSIENT_MESSAGE.some((re) => re.test(message))) {
    return {
      retryable: true, category: ERROR_CATEGORIES.EXTERNAL_SERVICE, code: code || 'TRANSIENT', message,
    };
  }
  // PostgreSQL unique-constraint conflicts inside a handler are treated as
  // idempotency collisions (permanent), not retried forever.
  if (error instanceof ResearchError) {
    const permanent = PERMANENT_CODES.has(error.code);
    return {
      retryable: !permanent,
      category: permanent
        ? (error.code === 'NOT_FOUND' ? ERROR_CATEGORIES.RESOURCE_MISSING
          : error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED' ? ERROR_CATEGORIES.PERMISSION_DENIED
            : error.code === 'VALIDATION_ERROR' ? ERROR_CATEGORIES.PAYLOAD_INVALID
              : ERROR_CATEGORIES.PERMANENT)
        : ERROR_CATEGORIES.RETRYABLE,
      code: error.code,
      message,
    };
  }
  // Unknown failures are retried within the bounded attempt budget; the
  // max-attempts gate prevents infinite loops.
  return {
    retryable: true,
    category: ERROR_CATEGORIES.RETRYABLE,
    code: code || 'UNKNOWN',
    message,
  };
}

export function isPermanentError(error) {
  return !classifyJobError(error).retryable;
}
