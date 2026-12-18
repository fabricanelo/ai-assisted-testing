/**
 * Egress proxy: the only way out of the browser the agent drives.
 *
 * The browser is launched with this proxy, and Playwright routes loopback traffic through it as well. The proxy
 * forwards requests to the allowed origins untouched and answers every other request itself with a 403: nothing
 * reaches another origin, whatever started the request (a navigation, a redirect, an image, a script, a form, a
 * new tab, an iframe). Unlike interception with route handlers, it also sees the second request of a redirect,
 * and leaves same-origin traffic inside the browser untouched.
 */
import http from 'node:http';
import net from 'node:net';

export type EgressProxy = { url: string; blocked: string[]; close: () => Promise<void> };

const HOP_BY_HOP = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer']);

export function blockedMessage(origin: string): string {
  return `Blocked by the test harness: ${origin} is outside the application under test.`;
}

export async function startEgressProxy(origins: string[], onBlocked: (request: string) => void = () => {}): Promise<EgressProxy> {
  const allowed = new Set(origins.map((o) => new URL(o).origin));
  const blocked: string[] = [];
  const sockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    req.socket.on('error', () => {});
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!allowed.has(target.origin)) {
      blocked.push(`${req.method} ${target.origin}${target.pathname}`);
      onBlocked(blocked[blocked.length - 1]);
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(blockedMessage(target.origin));
      return;
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k)) headers[k] = v;
    const upstream = http.request(
      { host: target.hostname, port: target.port || 80, method: req.method, path: `${target.pathname}${target.search}`, headers, agent: false },
      (up) => {
        const raw: string[] = [];
        for (let i = 0; i < up.rawHeaders.length; i += 2) if (!HOP_BY_HOP.has(up.rawHeaders[i].toLowerCase())) raw.push(up.rawHeaders[i], up.rawHeaders[i + 1]);
        res.writeHead(up.statusCode ?? 502, up.statusMessage, raw);
        up.pipe(res);
      },
    );
    // A connection the application drops reaches the browser as a dropped connection, not as an answer
    // invented by the proxy: the proxy must not change what the application does.
    upstream.on('error', () => req.socket.destroy());
    req.pipe(upstream);
  });

  // Tunnels (https, websockets): only to an allowed host and port.
  server.on('connect', (req, socket: net.Socket, head) => {
    socket.on('error', () => {});
    let host = '';
    let port = 0;
    try {
      const target = new URL(`http://${req.url ?? ''}`); // host:port, [v6]:port included
      host = target.hostname.replace(/^\[|\]$/g, '');
      port = Number(target.port || 80);
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const hostPart = net.isIPv6(host) ? `[${host}]` : host;
    const ok = [`https://${hostPart}:${port}`, `http://${hostPart}:${port}`].some((o) => allowed.has(new URL(o).origin));
    if (!ok) {
      blocked.push(`CONNECT ${req.url}`);
      onBlocked(blocked[blocked.length - 1]);
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect(port, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  const url = await new Promise<string>((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)));
  return {
    url,
    blocked,
    close: () =>
      new Promise<void>((ok) => {
        for (const s of sockets) s.destroy();
        server.close(() => ok());
      }),
  };
}
