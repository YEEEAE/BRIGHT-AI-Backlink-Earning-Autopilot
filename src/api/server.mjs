// Local HTTP server (zero dependencies). Production deployment is out of
// scope until the owner approves hosting; this binds localhost by default.
import { createServer } from 'node:http';
import { loadConfig } from '../core/config.mjs';
import { createPlatform } from '../platform.mjs';
import { createRouter } from './routes.mjs';

const config = loadConfig();
const router = createRouter(createPlatform({ config }));

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let body = {};
  if (req.method !== 'GET') {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) { res.writeHead(413).end('{"error":"body too large"}'); return; }
      chunks.push(chunk);
    }
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
    catch { res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid JSON"}'); return; }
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
  console.log(`backlink-earning-autopilot listening on http://127.0.0.1:${config.port}`);
});
