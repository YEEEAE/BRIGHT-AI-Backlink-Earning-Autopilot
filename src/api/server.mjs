// Local HTTP server. Production deployment is out of scope until the owner
// approves hosting; this binds localhost by default. Storage is PostgreSQL when
// AUTOPILOT_DATABASE_URL is set, otherwise the in-memory test adapter. Graceful
// shutdown closes the HTTP server and releases the connection pool.
import { createServer } from 'node:http';
import { loadConfig } from '../core/config.mjs';
import { createPlatform } from '../platform.mjs';
import { createRouter } from './routes.mjs';

const config = loadConfig();
const platform = createPlatform({ config });
const router = createRouter(platform);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let body = {};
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
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
    catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid JSON"}');
      return;
    }
  }
  try {
    const { status, json } = await router.handle({
      method: req.method, path: url.pathname,
      query: Object.fromEntries(url.searchParams), headers: req.headers, body,
    });
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
  } catch (e) {
    res.writeHead(e.status || 500, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: e.code || 'INTERNAL', message: e.message }));
  }
});

server.listen(config.port, '127.0.0.1', () => {
  console.log(`backlink-earning-autopilot listening on http://127.0.0.1:${config.port} (storage: ${platform.storageKind})`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`received ${signal}; closing server and storage`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(async () => {
    try { await platform.close(); } catch { /* pool already closed */ }
    clearTimeout(force);
    process.exit(0);
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
