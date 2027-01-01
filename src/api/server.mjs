// Local HTTP server. Production deployment is out of scope until the owner
// approves hosting; this binds localhost by default. Storage is PostgreSQL when
// AUTOPILOT_DATABASE_URL is set, otherwise the in-memory test adapter. Graceful
// shutdown closes the HTTP server and releases the connection pool. Logs are
// structured JSON with secret scrubbing; no credentials or payloads are logged.
import { createServer } from 'node:http';
import { loadConfig } from '../core/config.mjs';
import { createLogger } from '../core/logger.mjs';
import { createPlatform } from '../platform.mjs';
import { createRouter } from './routes.mjs';

const config = loadConfig();
const logger = createLogger({
  service: 'autopilot-api',
  secrets: [
    config.operatorToken, config.brightAiApiKey, config.aiApiKey, config.databaseUrl,
    config.contactEncryptionKey, config.contactHashKey, ...(config.contactEncryptionPreviousKeys || []),
    config.outreachUnsubscribeSecret, config.outreachWebhookSecret,
  ].filter(Boolean),
});
const platform = createPlatform({ config });
const router = createRouter(platform);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let body = {};
  let rawBody = null;
  if (req.method !== 'GET') {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) {
        res.writeHead(413, { 'content-type': 'application/json' }).end('{"error":"body too large"}');
        return;
      }
      chunks.push(chunk);
    }
    rawBody = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
    try { body = rawBody ? JSON.parse(rawBody) : {}; }
    catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid JSON"}');
      return;
    }
  }
  try {
    const { status, json } = await router.handle({
      method: req.method, path: url.pathname,
      query: Object.fromEntries(url.searchParams), headers: req.headers, body, rawBody,
      remoteAddress: req.socket.remoteAddress,
    });
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
  } catch (e) {
    const status = e.status || 500;
    const isDomainError = typeof e.status === 'number' && e.status < 500;
    if (!isDomainError) {
      logger.error('api_request_failed', {
        error_code: e.code || 'INTERNAL',
        port: config.port,
        outcome: 'error',
      });
    }
    const payload = {
      error: e.code || 'INTERNAL',
      message: isDomainError ? e.message : 'internal error',
    };
    if (e.retry_after_seconds !== undefined) payload.retry_after_seconds = e.retry_after_seconds;
    const headers = { 'content-type': 'application/json' };
    if (e.retry_after_seconds !== undefined) {
      headers['retry-after'] = String(e.retry_after_seconds);
    }
    res.writeHead(status, headers).end(JSON.stringify(payload));
  }
});

server.listen(config.port, '127.0.0.1', () => {
  logger.info('api_listening', {
    port: config.port, status: 'listening', storage: platform.storageKind,
  });
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('api_shutdown_started', { signal, status: 'shutting_down' });
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(async () => {
    try { await platform.close(); } catch { /* pool already closed */ }
    clearTimeout(force);
    logger.info('api_shutdown_completed', { signal, status: 'stopped' });
    process.exit(0);
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
