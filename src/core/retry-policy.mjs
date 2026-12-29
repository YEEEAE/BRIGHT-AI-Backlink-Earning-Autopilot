// Retry policy (P05): exponential backoff with bounded jitter. Attempts are
// 1-based (the first failure has attempts = 1). Jitter spreads concurrent
// retries so a restarting fleet does not stampede the queue.
export const DEFAULT_RETRY = Object.freeze({
  baseMs: 1000,
  maxMs: 3_600_000,
  jitter: 0.2,
});

export function computeBackoffMs(attempts, {
  baseMs = DEFAULT_RETRY.baseMs,
  maxMs = DEFAULT_RETRY.maxMs,
  jitter = DEFAULT_RETRY.jitter,
  random = Math.random,
} = {}) {
  const attempt = Math.max(1, Number(attempts) || 1);
  const exponential = Math.min(baseMs * (2 ** (attempt - 1)), maxMs);
  const ratio = Math.max(0, Math.min(1, Number(jitter) || 0));
  const spread = exponential * ratio;
  const offset = (random() * 2 - 1) * spread;
  return Math.max(0, Math.round(Math.min(maxMs, exponential + offset)));
}

export function backoffFromNow(attempts, now = () => new Date(), options = {}) {
  return new Date(now().getTime() + computeBackoffMs(attempts, options));
}
