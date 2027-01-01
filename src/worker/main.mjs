// Standalone background process: job worker + transactional-outbox dispatcher
// + scheduler, each with its own heartbeat row and graceful shutdown. Run with
// `npm run worker` against PostgreSQL (AUTOPILOT_DATABASE_URL). The in-memory
// test adapter is refused unless AUTOPILOT_ALLOW_MEMORY_WORKER=true is set
// explicitly for an ephemeral local demo, because it is not durable and cannot
// coordinate multiple workers.
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../core/config.mjs';
import { createLogger } from '../core/logger.mjs';
import { createPlatform } from '../platform.mjs';
import { createWorker } from './worker.mjs';
import { createOutboxDispatcher, createOutboxDispatcherRunner } from './outbox-dispatcher.mjs';
import { createScheduler } from './scheduler.mjs';

const config = loadConfig();

if (!config.databaseUrl && process.env.AUTOPILOT_ALLOW_MEMORY_WORKER !== 'true') {
  const fatal = createLogger({ service: 'autopilot-worker' });
  fatal.error('worker_refused_memory_storage', { error_code: 'DATABASE_REQUIRED', status: 'stopped' });
  console.error(
    'worker requires PostgreSQL (AUTOPILOT_DATABASE_URL); the in-memory adapter is '
    + 'not durable and cannot coordinate workers. Set AUTOPILOT_ALLOW_MEMORY_WORKER=true '
    + 'only for an ephemeral local demo.',
  );
  process.exit(1);
}

const workerId = config.workerId || `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
const logger = createLogger({
  service: 'autopilot-worker',
  workerId,
  secrets: [
    config.operatorToken, config.brightAiApiKey, config.aiApiKey, config.databaseUrl,
    config.contactEncryptionKey, config.contactHashKey, ...(config.contactEncryptionPreviousKeys || []),
    config.outreachUnsubscribeSecret, config.outreachWebhookSecret,
  ].filter(Boolean),
});

const platform = createPlatform({ config });
const worker = createWorker({
  platform,
  workerId: `${workerId}:jobs`,
  logger,
  concurrency: config.workerConcurrency,
  pollMs: config.workerPollMs,
  leaseMs: config.jobLeaseMs,
  heartbeatMs: config.workerHeartbeatMs,
  shutdownTimeoutMs: config.workerShutdownTimeoutMs,
  criticalErrorThreshold: config.workerCriticalErrorThreshold,
  now: () => new Date(),
});
const dispatcher = createOutboxDispatcher({
  platform, config, logger, now: () => new Date(),
});
const dispatcherRunner = createOutboxDispatcherRunner({
  dispatcher,
  platform,
  workerId: `${workerId}:outbox`,
  logger,
  concurrency: config.workerOutboxConcurrency,
  pollMs: config.workerPollMs,
  heartbeatMs: config.workerHeartbeatMs,
  shutdownTimeoutMs: config.workerShutdownTimeoutMs,
  criticalErrorThreshold: config.workerCriticalErrorThreshold,
  now: () => new Date(),
});
const scheduler = config.schedulerEnabled
  ? createScheduler({
    platform,
    schedulerId: `${workerId}:scheduler`,
    logger,
    intervalMs: config.schedulerIntervalMs,
    heartbeatMs: config.workerHeartbeatMs,
    sourceRevalidateDays: config.schedulerSourceRevalidateDays,
    shutdownTimeoutMs: config.workerShutdownTimeoutMs,
    criticalErrorThreshold: config.workerCriticalErrorThreshold,
    now: () => new Date(),
  })
  : null;

logger.info('worker_starting', {
  status: 'starting',
  storage: platform.storageKind,
  enqueued: 0,
});

const tasks = [worker.start(), dispatcherRunner.start()];
if (scheduler) tasks.push(scheduler.start());
const allTasks = Promise.all(tasks);

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('worker_shutdown_started', { signal, status: 'shutting_down' });
  const timeoutMs = config.workerShutdownTimeoutMs;
  const force = setTimeout(() => {
    logger.error('worker_shutdown_forced', { signal, status: 'forced', error_code: 'SHUTDOWN_TIMEOUT' });
    process.exit(1);
  }, timeoutMs + 5_000);
  force.unref();
  const stops = [worker.stop({ timeoutMs }), dispatcherRunner.stop({ timeoutMs })];
  if (scheduler) stops.push(scheduler.stop({ timeoutMs }));
  const outcomes = await Promise.all(stops);
  try { await platform.close(); } catch { /* pool already closed */ }
  clearTimeout(force);
  logger.info('worker_shutdown_completed', {
    signal,
    status: outcomes.every((o) => o.stopped) ? 'stopped' : 'timeout',
  });
  process.exit(outcomes.every((o) => o.stopped) ? 0 : 1);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

allTasks.catch((e) => {
  logger.error('worker_fatal', { error_code: e?.code || 'WORKER_FATAL', status: 'failed' });
  process.exitCode = 1;
});
