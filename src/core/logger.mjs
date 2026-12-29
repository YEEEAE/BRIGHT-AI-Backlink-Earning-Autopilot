// Structured JSON logging (P05-06). Every line is a JSON object with
// timestamp/level/service and correlation fields (worker_id, tenant_id,
// job_id/outbox_event_id, attempt, duration_ms, outcome, error_code).
// Secrets and bulk content are never written: sensitive keys are dropped,
// URLs/tokens/API keys are scrubbed, and known secret values passed by the
// caller are replaced with [REDACTED].
const SENSITIVE_KEY = /(authorization|token|password|passwd|secret|api[_-]?key|apikey|database[_-]?url|connection[_-]?string|dsn|bearer|key_hash|private_key|cookie)/i;
// Bulk/user content keys are dropped entirely (never logged, even truncated).
const DROPPED_KEYS = new Set([
  'body', 'content', 'content_html', 'html', 'text', 'source_text', 'excerpt',
  'exact_excerpt', 'subject', 'payload', 'variables', 'message_body', 'to', 'to_email', 'email',
  'description', 'notes', 'reviewer_notes',
]);

const ALLOWED_FIELDS = new Set([
  'tenant_id', 'job_id', 'outbox_event_id', 'attempt', 'duration_ms', 'outcome',
  'error_code', 'event', 'msg', 'count', 'status', 'queue', 'service',
  'worker_id', 'processed_count', 'consecutive_errors', 'signal', 'port',
  'period', 'tenants', 'tenant_count', 'scheduled', 'enqueued', 'skipped',
  'deduplicated', 'lease_ms', 'retryable', 'job_type', 'event_type',
  'error_category', 'critical', 'affected_services', 'storage',
]);

export function createScrubber(secrets = []) {
  const secretValues = secrets
    .filter((s) => typeof s === 'string' && s.length >= 4)
    .sort((a, b) => b.length - a.length);
  function scrubString(input) {
    let s = String(input);
    for (const secret of secretValues) {
      if (s.includes(secret)) s = s.split(secret).join('[REDACTED]');
    }
    s = s.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, 'postgresql://[REDACTED]');
    s = s.replace(/mysql:\/\/[^\s"']+/gi, 'mysql://[REDACTED]');
    s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
    s = s.replace(/\bapk_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
    s = s.replace(/\b(sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,})\b/g, '[REDACTED]');
    return s;
  }
  function scrubValue(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return scrubString(value).slice(0, 300);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (depth >= 2) return '[TRUNCATED]';
    if (Array.isArray(value)) return value.slice(0, 10).map((v) => scrubValue(v, depth + 1));
    if (typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (SENSITIVE_KEY.test(k) || DROPPED_KEYS.has(k)) continue;
        out[k] = scrubValue(v, depth + 1);
      }
      return out;
    }
    return '[UNSUPPORTED]';
  }
  return { scrubString, scrubValue };
}

export function createLogger({
  service = 'autopilot',
  workerId = null,
  sink = (line) => process.stdout.write(`${line}\n`),
  secrets = [],
  now = () => new Date(),
  base = {},
} = {}) {
  const scrubber = createScrubber(secrets);

  function write(level, event, fields = {}) {
    const record = {
      timestamp: now().toISOString(),
      level,
      service,
      ...base,
      ...(workerId ? { worker_id: workerId } : {}),
      event: scrubber.scrubString(event),
    };
    for (const [key, value] of Object.entries(fields || {})) {
      if (!ALLOWED_FIELDS.has(key)) continue;
      if (key === 'error_code' && value === null) continue;
      record[key] = scrubber.scrubValue(value);
    }
    sink(JSON.stringify(record));
    return record;
  }

  return {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
    scrubbed: scrubber,
    child(extra = {}) {
      return createLogger({
        service, workerId, sink, secrets, now, base: { ...base, ...extra },
      });
    },
  };
}
