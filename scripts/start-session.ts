/**
 * Starts one exploration run and exposes it to an agent over a local HTTP API.
 *
 *   npx tsx scripts/start-session.ts --run poc-001 --charter POC-01 --app http://localhost:4300 --api http://localhost:8092
 *
 * Endpoints (localhost only):
 *   GET  /tools                 tools the agent may call (MCP definitions, allowlisted)
 *   POST /call  {tool, args}    call one MCP tool; returns the MCP text and the evidence captured after it
 *   POST /axe                   run axe-core on the current page
 *   GET  /evidence              evidence index (IDs, types, summaries)
 *   POST /finish                close the browser and write the run manifest
 *
 * An LLM agent loop, or a person, drives the run through these endpoints.
 * The harness, not the agent, writes the action log and the evidence.
 */
import http from 'node:http';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { HarnessInputError, McpSession } from '../src/harness/session';

const { values } = parseArgs({
  options: {
    run: { type: 'string' },
    charter: { type: 'string' },
    app: { type: 'string' },
    api: { type: 'string', default: '' },
    port: { type: 'string', default: '7300' },
    budget: { type: 'string', default: '60' },
    'runs-dir': { type: 'string', default: 'runs' },
  },
});
if (!values.run || !values.charter || !values.app) {
  console.error('usage: start-session.ts --run <id> --charter <id> --app <url> [--api <url>] [--port 7300] [--budget 60]');
  process.exit(2);
}

const runDir = resolve(values['runs-dir']!, values.run);
const session = new McpSession({
  runId: values.run,
  runDir,
  charterId: values.charter,
  appUrl: values.app,
  allowedOrigins: values.api ? [new URL(values.api).origin] : [],
  stepBudget: Number(values.budget),
});

async function main() {
  await session.start();
  const server = http.createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      let out: unknown;
      if (req.method === 'GET' && req.url === '/tools') out = await session.listTools();
      else if (req.method === 'POST' && req.url === '/call') out = await session.callTool(body.tool, body.args ?? {});
      else if (req.method === 'POST' && req.url === '/axe') out = await session.runAxe();
      else if (req.method === 'GET' && req.url === '/evidence') out = session.evidenceIndex();
      else if (req.method === 'POST' && req.url === '/finish') {
        await session.finish(body.manifest_extra ?? {});
        send(res, 200, { finished: true, run_dir: runDir });
        server.close();
        return;
      } else return send(res, 404, { error: 'not found' });
      send(res, 200, out);
    } catch (err) {
      send(res, err instanceof HarnessInputError ? 400 : 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  server.listen(Number(values.port), '127.0.0.1', () => console.log(`run ${values.run}: harness listening on http://127.0.0.1:${values.port}, writing to ${runDir}`));
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((ok, fail) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try {
        ok(data ? JSON.parse(data) : {});
      } catch (e) {
        fail(e);
      }
    });
  });
}

function send(res: http.ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
