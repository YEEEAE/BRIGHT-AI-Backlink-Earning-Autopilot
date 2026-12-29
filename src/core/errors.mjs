export class ResearchError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'ResearchError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
export const err = {
  validation: (m, d) => new ResearchError('VALIDATION_ERROR', m, 422, d),
  notFound: (m = 'resource') => new ResearchError('NOT_FOUND', `${m} not found`, 404),
  conflict: (m, d) => new ResearchError('CONFLICT', m, 409, d),
  unauthorized: (m = 'operator authorization required') => new ResearchError('UNAUTHORIZED', m, 401),
  forbidden: (m) => new ResearchError('FORBIDDEN', m, 403),
  disabled: (m) => new ResearchError('FEATURE_DISABLED', m, 503),
  rateLimited: () => new ResearchError('RATE_LIMITED', 'rate limit exceeded', 429),
  payloadTooLarge: (m) => new ResearchError('PAYLOAD_TOO_LARGE', m, 413),
};
