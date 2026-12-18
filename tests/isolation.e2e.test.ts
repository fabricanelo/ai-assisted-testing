/**
 * Network isolation of the browser the agent drives: nothing may reach an origin outside the application,
 * however the request starts. A second local server plays "outside" and records every request it gets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpSession } from '../src/harness/session';

const listen = (handler: http.RequestListener) =>
  new Promise<{ url: string; close: () => void }>((ok) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() }));
  });

test('no request reaches another origin: subresources, scripts, links, forms and redirects included', { timeout: 120_000 }, async () => {
  const outsideHits: string[] = [];
  const outside = await listen((req, res) => {
    outsideHits.push(`${req.method} ${req.url}`);
    res.end('outside');
  });
  const app = await listen((req, res) => {
    if (req.url === '/away') {
      res.writeHead(302, { location: `${outside.url}/landing` });
      return res.end();
    }
    if (req.url === '/old') {
      res.writeHead(301, { location: '/new' });
      return res.end();
    }
    res.setHeader('content-type', 'text/html');
    if (req.url === '/new') return res.end('<h1>New page</h1>');
    res.end(`<h1>App</h1>
<img src="${outside.url}/pixel.png" alt="tracker">
<script>fetch('${outside.url}/api').catch(() => {}); new Image().src = '${outside.url}/beacon';</script>
<a href="${outside.url}/link">Outside link</a>
<form method="post" action="${outside.url}/collect"><button>Send</button></form>`);
  });

  const runDir = mkdtempSync(join(tmpdir(), 'isolation-'));
  const session = new McpSession({ runId: 'iso-001', runDir, charterId: 'ISO', appUrl: app.url, allowedOrigins: [], stepBudget: 20 });
  try {
    await session.start();
    const home = await session.callTool('browser_navigate', { url: `${app.url}/` });
    const ref = (role: string, name: string) => home.text.split('\n').find((l) => l.includes(`${role} "${name}"`))?.match(/\[ref=([^\]]+)\]/)?.[1] ?? '';
    await session.callTool('browser_click', { element: 'Outside link', target: ref('link', 'Outside link') });
    await session.callTool('browser_navigate', { url: `${app.url}/` });
    await session.callTool('browser_click', { element: 'Send', target: ref('button', 'Send') });
    const away = await session.callTool('browser_navigate', { url: `${app.url}/away` });
    assert.match(away.text, /Blocked by the test harness: http:\/\/127\.0\.0\.1:\d+ is outside the application under test/);
    const internal = await session.callTool('browser_navigate', { url: `${app.url}/old` });
    assert.match(internal.text, /New page/, 'a redirect inside the application still works');
    assert.match(internal.text, /Page URL: http:\/\/127\.0\.0\.1:\d+\/new/);
  } finally {
    await session.finish({});
    app.close();
    outside.close();
  }
  assert.deepEqual(outsideHits, [], 'the outside server never received a request');
  const evidence = JSON.parse(readFileSync(join(runDir, 'evidence-index.json'), 'utf8'));
  assert.ok(evidence.items?.some?.((e: { type: string }) => e.type === 'request_failed') ?? JSON.stringify(evidence).includes('request_failed'), 'blocked requests are visible as evidence');
});

test('requests answered without a body (204, 205, 304) are not recorded as failed evidence; real failures still are', { timeout: 120_000 }, async () => {
  const app = await listen((req, res) => {
    if (req.method === 'DELETE' && req.url === '/api/items/1') return res.writeHead(204, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end();
    if (req.method === 'DELETE' && req.url === '/api/items/2') return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    if (req.method === 'PUT' && req.url === '/api/form/reset') return res.writeHead(205).end();
    if (req.url === '/api/cached') return res.writeHead(304, { etag: '"v1"' }).end();
    if (req.url === '/api/broken') return req.socket.destroy();
    res.setHeader('content-type', 'text/html');
    res.end(`<h1>Items</h1><p id="out">working</p><script>
      (async () => {
        const r = [];
        for (const [m, p, h] of [['DELETE', '/api/items/1'], ['DELETE', '/api/items/2'], ['PUT', '/api/form/reset'], ['GET', '/api/cached', { 'if-none-match': '"v1"' }], ['GET', '/api/broken']]) {
          try { r.push((await fetch(p, { method: m, headers: h || {} })).status); } catch { r.push('error'); }
        }
        document.getElementById('out').textContent = 'done ' + r.join(',');
      })();</script>`);
  });
  const runDir = mkdtempSync(join(tmpdir(), 'bodiless-'));
  const session = new McpSession({ runId: 'iso-002', runDir, charterId: 'ISO', appUrl: app.url, allowedOrigins: [], stepBudget: 5 });
  try {
    await session.start();
    await session.callTool('browser_navigate', { url: `${app.url}/` });
    await session.callTool('browser_wait_for', { text: 'done' });
    const page = await session.callTool('browser_snapshot', {});
    assert.match(page.text, /done 204,200,205,304,error/, page.text.slice(0, 1500));
  } finally {
    await session.finish({});
    app.close();
  }
  const failed = (JSON.parse(readFileSync(join(runDir, 'evidence-index.json'), 'utf8')) as { type: string; summary: string }[]).filter((e) => e.type === 'request_failed');
  assert.ok(!failed.some((e) => /\/api\/(items|form|cached)/.test(e.summary)), failed.map((e) => e.summary).join(' | '));
  assert.ok(failed.some((e) => e.summary.includes('/api/broken')), 'a request that really failed is still evidence');
});
