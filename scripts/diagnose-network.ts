/**
 * Network diagnostic for this machine's browser: do same-origin requests that succeed get reported as failed?
 *
 *   npm run diagnose:network
 *
 * Starts a local server, opens a page in Chromium and sends the requests a typical web application sends
 * (GET 200, POST 201, PUT 200, DELETE 204, DELETE 200), under three network setups:
 *
 *   none       no isolation at all (reference)
 *   previous   the isolation used up to the first pilot: every request intercepted by a route handler
 *   harness    the current isolation, as agent sessions use it: egress proxy plus blocking other origins by URL
 *
 * For each setup it prints what the page received and which requests the browser reported as failed, with the
 * HTTP status that had already arrived. A request the page received correctly but the browser reported as failed
 * is a false failure; the harness's evidence collector ignores the known case (an answer without a body: 204,
 * 205, 304) and records every other failure.
 * Nothing leaves the machine; no key, model or practice application is involved.
 */
import http from 'node:http';
import os from 'node:os';
import { chromium, type BrowserContext } from 'playwright';
import { installNetworkIsolation } from '../src/harness/session';
import { startEgressProxy } from '../src/harness/egress-proxy';

type Mode = 'none' | 'previous' | 'harness';
const CALLS: { method: string; path: string; status: number; headers?: Record<string, string> }[] = [
  { method: 'GET', path: '/api/items', status: 200 },
  { method: 'POST', path: '/api/items', status: 201 },
  { method: 'PUT', path: '/api/items/1', status: 200 },
  { method: 'DELETE', path: '/api/items/1', status: 204 },
  // 204 sent with content-type application/json and no-store, as many APIs do
  { method: 'DELETE', path: '/api/items/3', status: 204 },
  { method: 'DELETE', path: '/api/items/2', status: 200 },
  { method: 'PUT', path: '/api/form/reset', status: 205 },
  // a conditional request: the server answers 304 Not Modified
  { method: 'GET', path: '/api/cached', status: 304, headers: { 'if-none-match': '"v1"' } },
];

export async function diagnose(mode: Mode) {
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html');
      return res.end('<h1>Diagnostic</h1>');
    }
    const call = CALLS.find((c) => c.method === req.method && c.path === req.url);
    if (!call) return res.writeHead(404).end();
    if (call.path === '/api/items/3') return res.writeHead(204, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end();
    if (call.status === 204 || call.status === 205) return res.writeHead(call.status).end();
    if (call.status === 304) return res.writeHead(304, { etag: '"v1"' }).end();
    res.writeHead(call.status, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const origin = await new Promise<string>((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
  const proxy = mode === 'harness' ? await startEgressProxy([origin]) : null;
  const browser = await chromium.launch(proxy ? { proxy: { server: proxy.url } } : {});
  const context: BrowserContext = await browser.newContext();
  if (mode === 'harness') await installNetworkIsolation(context, [origin]);
  if (mode === 'previous') {
    await context.route('**/*', async (route) => {
      if (new URL(route.request().url()).origin !== origin) return route.abort('blockedbyclient');
      if (!route.request().isNavigationRequest()) return route.continue();
      return route.fulfill({ response: await route.fetch({ maxRedirects: 0 }) });
    });
  }
  const failed: string[] = [];
  const answered = new WeakMap<object, number>();
  context.on('response', (res) => answered.set(res.request(), res.status()));
  context.on('requestfailed', (r) => failed.push(`${r.method()} ${new URL(r.url()).pathname} (${r.failure()?.errorText}${answered.has(r) ? `, answered ${answered.get(r)}` : ''})`));
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    const received = await page.evaluate(async (calls) => {
      const out: string[] = [];
      for (const { method, path, headers } of calls) {
        try {
          const r = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(headers ?? {}) }, body: method === 'GET' || method === 'DELETE' ? undefined : '{}' });
          out.push(`${method} ${path} → ${r.status}`);
        } catch (e) {
          out.push(`${method} ${path} → error ${(e as Error).message}`);
        }
      }
      return out;
    }, CALLS);
    await page.waitForTimeout(500);
    // Which answer statuses were reported as failed although the page received them.
    const falseByStatus = [...new Set(failed.flatMap((f) => (received.some((r) => r.startsWith(f.split(' (')[0]) && !r.includes('error')) ? [f.match(/answered (\d+)/)?.[1] ?? '?'] : [])))];
    return { mode, received, reported_failed: failed, false_failures: failed.filter((f) => received.some((r) => r.startsWith(f.split(' (')[0]) && !r.includes('error'))).length, false_failure_statuses: falseByStatus };
  } finally {
    await browser.close();
    await proxy?.close();
    server.close();
  }
}

async function main() {
  console.log(`${os.platform()} ${os.release()} · Chromium ${chromium.executablePath().split(/[\\/]/).slice(-3).join('/')}\n`);
  for (const mode of ['none', 'previous', 'harness'] as Mode[]) {
    const r = await diagnose(mode);
    console.log(`${mode.padEnd(9)} received: ${r.received.join(' | ')}`);
    console.log(`${' '.repeat(9)} reported as failed: ${r.reported_failed.join(' | ') || 'none'}  → false failures: ${r.false_failures} (statuses: ${r.false_failure_statuses.join(', ') || 'none'})\n`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
