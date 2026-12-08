// Static storefront server. Serves public/ and a /config.js with the service URLs.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, 'public');
const port = Number(process.env.PORT ?? 3000);
const BACKEND_URL = process.env.BACKEND_URL ?? 'http://localhost:4000';
const PAYMENT_URL = process.env.PAYMENT_URL ?? 'http://localhost:4242';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/config.js') {
    res.writeHead(200, { 'content-type': TYPES['.js'], 'cache-control': 'no-store' });
    return res.end(`window.CONFIG = ${JSON.stringify({ BACKEND_URL, PAYMENT_URL })};`);
  }
  const file = normalize(join(publicDir, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(publicDir)) {
    res.writeHead(403);
    return res.end();
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    // SPA fallback
    const body = await readFile(join(publicDir, 'index.html'));
    res.writeHead(200, { 'content-type': TYPES['.html'] });
    res.end(body);
  }
}).listen(port, () => console.log(`[frontend] listening on http://localhost:${port}`));
