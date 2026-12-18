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
    assert.match(away.text, /Blocked by the test harness: this page redirects to http:\/\/127\.0\.0\.1:\d+, outside the application under test/);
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

test('same-origin requests that succeed are not reported as failed (GET, POST, PUT, DELETE with 204 and 200)', { timeout: 60_000 }, async () => {
  const { diagnose } = await import('../scripts/diagnose-network');
  const r = await diagnose('harness');
  assert.ok(r.received.every((x) => !x.includes('error')), r.received.join(' | '));
  assert.deepEqual(r.reported_failed, []);
});
