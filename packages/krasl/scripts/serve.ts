// Minimal static file server for trying the browser build: `npm run serve -w @krasl/krasl [port]`
// then open http://localhost:<port>/examples/browser/
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('../../../../..', import.meta.url)));
const port = Number(process.argv[2] || process.env.PORT || 8765);
// loopback only by default; set HOST (e.g. HOST=0.0.0.0) to expose it on the network
const host = process.env.HOST || '127.0.0.1';
const TYPES: Partial<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.krasl': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8', '.lua': 'text/plain; charset=utf-8', '.r': 'text/plain; charset=utf-8',
};

createServer(async (req, res) => {
  try {
    let p = normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)).replace(/^([/\\])+/, '');
    let file = join(root, p);
    if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  }
}).listen(port, host, () => console.log(`krasl dev server: http://${host.includes(':') ? `[${host}]` : host}:${port}/examples/browser/`));
