import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml' };

/**
 * The demo application: a static page plus one API endpoint that always fails (defect DEMO-01).
 * It exists so the whole pipeline can run anywhere, with nothing but this repository.
 */
export function startDemoApp(port = 0): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/subscribe') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal error' }));
      return;
    }
    const file = req.url === '/' ? 'index.html' : (req.url ?? '').replace(/^\/+/, '');
    if (!/^[a-z-]+\.(html|svg)$/.test(file)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = readFileSync(join(__dirname, 'app', file));
      res.writeHead(200, { 'content-type': types[file.slice(file.lastIndexOf('.'))] });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const { port: actual } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${actual}`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
