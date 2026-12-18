/**
 * Network isolation against every other way out we know of. An "outside" server listens on every interface,
 * over TCP and UDP, and counts every connection and packet it receives; the page under test tries to reach it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpSession } from '../src/harness/session';
import { startEgressProxy } from '../src/harness/egress-proxy';

function outsideServer() {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`HTTP ${req.method} ${req.url}`);
    res.end('outside');
  });
  server.on('connection', (s: net.Socket) => seen.push(`TCP from ${s.remoteAddress}`));
  server.on('upgrade', (req, socket) => {
    seen.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => seen.push('UDP packet'));
  // Every interface; IPv4 only where the machine has no IPv6.
  const listenAll = (done: () => void) => {
    server.once('error', () => server.listen(0, '0.0.0.0'));
    server.once('listening', done);
    server.listen(0, '::');
  };
  return new Promise<{ port: number; udpPort: number; seen: string[]; close: () => void }>((ok) => {
    listenAll(() =>
      udp.bind(0, '127.0.0.1', () =>
        ok({
          port: (server.address() as net.AddressInfo).port,
          udpPort: udp.address().port,
          seen,
          close: () => {
            server.close();
            udp.close();
          },
        }),
      ),
    );
  });
}

test('nothing reaches another origin: iframes, new tabs, popups, WebSockets, beacons, service workers, loopback aliases, WebRTC', { timeout: 180_000 }, async () => {
  const outside = await outsideServer();
  const targets = [`http://127.0.0.1:${outside.port}`, `http://localhost:${outside.port}`, `http://[::1]:${outside.port}`, `http://127.0.0.2:${outside.port}`];
  const app = http.createServer((req, res) => {
    if (req.url === '/sw.js') {
      res.setHeader('content-type', 'text/javascript');
      return res.end(`self.addEventListener('install', (e) => e.waitUntil(Promise.allSettled(${JSON.stringify(targets)}.map((t) => fetch(t + '/from-service-worker')))));`);
    }
    res.setHeader('content-type', 'text/html');
    res.end(`<h1>Ways out</h1>
<iframe src="${targets[0]}/iframe"></iframe>
<a href="${targets[0]}/new-tab" target="_blank">Open outside in a new tab</a>
<p id="state">running</p>
<script>
  setTimeout(() => (document.getElementById('state').textContent = 'done'), 3000);
  (async () => {
    for (const t of ${JSON.stringify(targets)}) {
      fetch(t + '/fetch', { mode: 'no-cors' }).catch(() => {});
      navigator.sendBeacon(t + '/beacon', 'x');
      try { const ws = new WebSocket(t.replace('http', 'ws') + '/ws'); ws.onerror = () => {}; } catch {}
    }
    window.open('${targets[1]}/popup');
    try {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${outside.udpPort}' }] });
      pc.createDataChannel('x');
      await pc.setLocalDescription(await pc.createOffer());
    } catch {}
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  })();
</script>`);
  });
  const appUrl = await new Promise<string>((ok) => app.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(app.address() as net.AddressInfo).port}`)));
  const runDir = mkdtempSync(join(tmpdir(), 'iso-adv-'));
  const session = new McpSession({ runId: 'iso-003', runDir, charterId: 'ISO', appUrl, allowedOrigins: [], stepBudget: 10 });
  try {
    await session.start();
    const home = await session.callTool('browser_navigate', { url: `${appUrl}/` });
    await session.callTool('browser_wait_for', { text: 'done' });
    const link = home.text.split('\n').find((l) => l.includes('link "Open outside in a new tab"'))?.match(/\[ref=([^\]]+)\]/)?.[1] ?? '';
    await session.callTool('browser_click', { element: 'Open outside in a new tab', target: link });
    await session.callTool('browser_wait_for', { time: 2 });
  } finally {
    await session.finish({});
    app.close();
    await new Promise((r) => setTimeout(r, 500));
    outside.close();
  }
  assert.deepEqual(outside.seen, [], 'the outside server received nothing, over TCP or UDP');
  // The attempts did happen: they were stopped, and the stops are on record.
  const failed = (JSON.parse(readFileSync(join(runDir, 'evidence-index.json'), 'utf8')) as { type: string; summary: string }[]).filter((e) => e.type === 'request_failed');
  const proxyBlocks = existsSync(join(runDir, 'instrument-events.jsonl')) ? readFileSync(join(runDir, 'instrument-events.jsonl'), 'utf8').split('\n').filter((l) => l.includes('blocked_by_egress_proxy')) : [];
  console.log(`# attempts stopped in the browser: ${failed.length}; stopped at the proxy: ${proxyBlocks.length}`);
  for (const path of ['/iframe', '/fetch', '/beacon', '/popup', '/new-tab']) {
    assert.ok([...failed.map((e) => e.summary), ...proxyBlocks].some((x) => x.includes(path)), `the ${path} attempt was made and stopped`);
  }
  const manifest = JSON.parse(readFileSync(join(runDir, 'run-manifest.json'), 'utf8'));
  assert.equal(manifest.network.isolation, 'egress proxy plus blocking of other origins by URL');
});

test('the egress proxy alone forwards only the allowed origin, refuses tunnels elsewhere, and records what it blocked', { timeout: 30_000 }, async () => {
  const outside = await outsideServer();
  const app = http.createServer((_req, res) => res.end('app'));
  const appPort = await new Promise<number>((ok) => app.listen(0, '127.0.0.1', () => ok((app.address() as net.AddressInfo).port)));
  const blockedLog: string[] = [];
  const proxy = await startEgressProxy([`http://127.0.0.1:${appPort}`], (r) => blockedLog.push(r));
  const viaProxy = (url: string) =>
    new Promise<{ status: number; body: string }>((ok, fail) => {
      const p = new URL(proxy.url);
      http
        .get({ host: p.hostname, port: p.port, path: url, headers: { host: new URL(url).host } }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => ok({ status: res.statusCode ?? 0, body }));
        })
        .on('error', fail);
    });
  const tunnel = (target: string) =>
    new Promise<string>((ok) => {
      const s = net.connect(Number(new URL(proxy.url).port), '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
      s.once('data', (d) => {
        ok(d.toString().split('\r\n')[0]);
        s.destroy();
      });
    });
  try {
    assert.deepEqual(await viaProxy(`http://127.0.0.1:${appPort}/`), { status: 200, body: 'app' });
    const refused = await viaProxy(`http://127.0.0.1:${outside.port}/x`);
    assert.equal(refused.status, 403);
    assert.match(refused.body, /is outside the application under test/);
    assert.match(await tunnel(`127.0.0.1:${outside.port}`), /403/);
    assert.match(await tunnel(`127.0.0.1:${appPort}`), /200 Connection Established/, 'a tunnel to the application itself (websockets) is allowed');
    assert.equal(blockedLog.length, 2);
  } finally {
    await proxy.close();
    app.close();
    outside.close();
  }
  assert.deepEqual(outside.seen, []);
});

test('reports of failed loads after a 204 answer are kept as instrument events, not shown as evidence', { timeout: 60_000 }, async () => {
  const app = http.createServer((req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end();
    res.setHeader('content-type', 'text/html');
    res.end(`<p id="s">wait</p><script>fetch('/api/x', { method: 'DELETE' }).then((r) => (document.getElementById('s').textContent = 'deleted ' + r.status));</script>`);
  });
  const appUrl = await new Promise<string>((ok) => app.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(app.address() as net.AddressInfo).port}`)));
  const runDir = mkdtempSync(join(tmpdir(), 'iso-instr-'));
  const session = new McpSession({ runId: 'iso-004', runDir, charterId: 'ISO', appUrl, allowedOrigins: [], stepBudget: 5 });
  let shown = '';
  try {
    await session.start();
    await session.callTool('browser_navigate', { url: `${appUrl}/` });
    const r = await session.callTool('browser_wait_for', { text: 'deleted 204' });
    shown = r.text + JSON.stringify(r.evidence);
  } finally {
    await session.finish({});
    app.close();
  }
  assert.doesNotMatch(shown, /ERR_ABORTED|request_failed/, 'the agent is not told about it');
  const evidence = JSON.parse(readFileSync(join(runDir, 'evidence-index.json'), 'utf8')) as { type: string }[];
  assert.ok(!evidence.some((e) => e.type === 'request_failed'));
  // Whether this browser reports the 204 as a failed load depends on the platform; when it does, it is kept.
  const file = join(runDir, 'instrument-events.jsonl');
  if (existsSync(file)) {
    const events = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(events.every((e) => e.kind !== 'answer_reported_as_failed_load' || (e.status_received === 204 && /ERR_ABORTED/.test(e.original_error))));
    const manifest = JSON.parse(readFileSync(join(runDir, 'run-manifest.json'), 'utf8'));
    assert.match(manifest.integrity.instrument_events_sha256, /^[0-9a-f]{64}$/);
  }
});
