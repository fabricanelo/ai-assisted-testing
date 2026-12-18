import { chromium, type Browser, type BrowserContext } from 'playwright';
import { createConnection } from '@playwright/mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { EvidenceCollector } from './evidence-collector';
import { startEgressProxy, type EgressProxy } from './egress-proxy';
import { appendJsonLine, runPaths, sha256, writeJson, type ActionLogEntry } from '../shared/run-files';

/**
 * Metadata a caller may add to the run manifest, under "extra". Everything else in the manifest
 * (identity, configuration, versions, counts, integrity) belongs to the harness and cannot be set from outside.
 */
export const MANIFEST_EXTRA_FIELDS = ['agent', 'model', 'model_version', 'prompt_version', 'temperature', 'demo', 'app', 'notes'] as const;
export type ManifestExtra = Partial<Record<(typeof MANIFEST_EXTRA_FIELDS)[number], string | number | boolean>>;

export class HarnessInputError extends Error {}

export function validateManifestExtra(extra: unknown): ManifestExtra {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) throw new HarnessInputError('manifest_extra must be an object');
  const out: ManifestExtra = {};
  for (const [key, value] of Object.entries(extra)) {
    if (!(MANIFEST_EXTRA_FIELDS as readonly string[]).includes(key)) {
      throw new HarnessInputError(`"${key}" is not an allowed manifest field; allowed: ${MANIFEST_EXTRA_FIELDS.join(', ')}`);
    }
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw new HarnessInputError(`"${key}" must be a string, number or boolean`);
    if (typeof value === 'string' && value.length > 1000) throw new HarnessInputError(`"${key}" is longer than 1000 characters`);
    out[key as keyof ManifestExtra] = value as string | number | boolean;
  }
  return out;
}

/** The harness's own accessibility scan. Not an MCP tool, but logged and budgeted like one. */
const AXE_TOOL = 'harness_axe_scan';

export const HARNESS_VERSION = '0.5.0'; // 0.5: egress proxy, instrument events, bodiless answers (first pilot ran on 0.4)

/**
 * MCP tools the agent may use. Everything else is refused and logged.
 * Tools that run arbitrary code or touch the file system are left out on purpose,
 * so every agent action is an observable browser interaction.
 */
export const ALLOWED_TOOLS = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_hover',
  'browser_wait_for',
]);

export type SessionOptions = {
  runId: string;
  runDir: string;
  charterId: string;
  /** Base URL of the application under test. Navigation outside its origin is refused. */
  appUrl: string;
  /** Extra origins the browser may contact (for example the API). */
  allowedOrigins: string[];
  stepBudget: number;
};

export type ToolCallResult = {
  action_id: string;
  allowed: boolean;
  is_error: boolean;
  status: 'executed' | 'refused' | 'failed';
  /** What the agent sees: the MCP response text. */
  text: string;
  /** Evidence captured right after the action. The agent may cite these IDs. */
  evidence: { id: string; type: string; summary: string }[];
};

/**
 * One exploration run: a browser, the Playwright MCP server driving it,
 * an MCP client the agent talks through, the evidence collector and the action log.
 */
  /**
 * Network isolation, in two layers. The egress proxy (egress-proxy.ts) is the boundary: the browser is
 * launched with it, so every request to another origin is answered by the harness with a 403, redirects,
 * new tabs and iframes included. On top of that, requests whose URL is on another origin are aborted inside
 * the browser before they reach the proxy, and show up as failed requests in the evidence.
 *
 * Same-origin requests are never intercepted inside the browser, and redirects are checked where they happen,
 * at the proxy, instead of by re-fetching navigations from a route handler.
 */
export async function installNetworkIsolation(context: BrowserContext, origins: string[]): Promise<void> {
  const allowed = new Set(origins.map((o) => new URL(o).origin));
  await context.route((url) => !allowed.has(url.origin), (route) => route.abort('blockedbyclient'));
}

export class McpSession {
  private browser!: Browser;
  private proxy?: EgressProxy;
  private context!: BrowserContext;
  private client!: Client;
  private collector!: EvidenceCollector;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private finished = false;
  private readonly startedAt = new Date().toISOString();
  private readonly paths;

  constructor(private readonly options: SessionOptions) {
    this.paths = runPaths(options.runDir);
  }

  async start(): Promise<void> {
    mkdirSync(this.paths.mcpResponsesDir, { recursive: true });
    const origins = [new URL(this.options.appUrl).origin, ...this.options.allowedOrigins.map((o) => new URL(o).origin)];
    this.proxy = await startEgressProxy(origins, (request) => this.collector?.instrument({ kind: 'blocked_by_egress_proxy', request }));
    // Playwright sends loopback traffic through the proxy too (it adds <-loopback> to the bypass list).
    // WebRTC could send UDP around the proxy; this policy forbids UDP that does not go through a proxy.
    this.browser = await chromium.launch({ proxy: { server: this.proxy.url }, args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
    this.context = await this.browser.newContext({ viewport: { width: 1280, height: 800 } });
    // The collector is attached BEFORE the MCP server gets the context, so it sees every event.
    this.collector = new EvidenceCollector(this.options.runId, this.options.runDir, this.context);
    await installNetworkIsolation(this.context, origins);
    const server = await createConnection(
      {
        outputDir: join(this.options.runDir, 'mcp-output'),
        snapshot: { mode: 'full' },
        codegen: 'none',
        imageResponses: 'omit',
        // Network isolation is enforced by the harness itself (egress proxy and installNetworkIsolation).
      },
      // Hand our own context to the MCP server: agent and collector share one browser context.
      async () => this.context,
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    this.client = new Client({ name: 'ai-assisted-testing-harness', version: HARNESS_VERSION });
    await this.client.connect(clientTransport);
  }


  /** Tools offered to the agent: the MCP server's own definitions, filtered by the allowlist. */
  async listTools() {
    const { tools } = await this.client.listTools();
    return tools.filter((t) => ALLOWED_TOOLS.has(t.name));
  }

  /** One MCP tool call requested by the agent. */
  callTool(tool: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    return this.exclusive(() =>
      this.perform(
        tool,
        args,
        async () => {
          const result = await this.client.callTool({ name: tool, arguments: args });
          const content = (result.content ?? []) as { type: string; text?: string }[];
          return { text: this.inlineFileReferences(content.map((c) => c.text ?? '').join('\n')), isError: Boolean(result.isError) };
        },
        (actionId, text) => this.collector.captureAfterAction(actionId, text),
      ),
    );
  }

  /** Accessibility scan requested by the agent. An action like any other: logged, and counted against the budget. */
  runAxe(): Promise<ToolCallResult> {
    return this.exclusive(() =>
      this.perform(
        AXE_TOOL,
        {},
        async () => ({ text: '', isError: false }),
        (actionId) => this.collector.captureAxe(actionId),
      ),
    );
  }

  /**
   * Runs one action at a time, in the order the calls arrive. The agent reaches the harness over HTTP and
   * can send requests concurrently; without this, two actions could interleave on the same page, their
   * evidence could be captured for the wrong action, and the log could be written out of sequence.
   */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(() => {
      if (this.finished) throw new Error('the session is finished; no more actions are accepted');
      return fn();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * The single path every action takes: numbering, the refusal rules (budget first), execution,
   * evidence capture, and the action log entry. Every action gets exactly one log entry, whatever happens:
   * executed, refused by policy, or failed with an exception (recorded with the phase where it failed).
   */
  private async perform(
    tool: string,
    args: Record<string, unknown>,
    run: () => Promise<{ text: string; isError: boolean }>,
    capture: (actionId: string, text: string) => Promise<string[]>,
  ): Promise<ToolCallResult> {
    this.seq += 1;
    const seq = this.seq;
    const actionId = `ACT-${String(seq).padStart(3, '0')}`;
    const startedAt = new Date();
    const refusal = this.refusalReason(tool, args);

    let text = '';
    let toolError = false;
    let evidenceIds: string[] = [];
    let error: ActionLogEntry['error'];
    const describe = (phase: 'execution' | 'evidence_capture', err: unknown) => ({
      phase,
      name: err instanceof Error ? err.name : 'Error',
      message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });

    if (refusal) {
      text = `Refused by harness: ${refusal}`;
    } else {
      try {
        ({ text, isError: toolError } = await run());
      } catch (err) {
        error = describe('execution', err);
      }
      if (!error) {
        try {
          evidenceIds = await capture(actionId, text);
        } catch (err) {
          error = describe('evidence_capture', err);
          // Keep only what was really captured before the failure; nothing is made up.
          evidenceIds = this.collector.all().filter((e) => e.action_id === actionId).map((e) => e.id);
        }
      }
      if (error) text = `${text ? `${text}\n\n` : ''}Harness error during ${error.phase.replace('_', ' ')}: ${error.message}`;
    }

    const status: ToolCallResult['status'] = refusal ? 'refused' : error ? 'failed' : 'executed';
    const isError = status !== 'executed' || toolError;
    const responseFile = join('mcp-responses', `${actionId}.md`);
    writeFileSync(join(this.options.runDir, responseFile), text);
    const entry: ActionLogEntry = {
      id: actionId,
      seq,
      started_at: startedAt.toISOString(),
      duration_ms: Date.now() - startedAt.getTime(),
      tool,
      arguments: args,
      allowed: !refusal,
      is_error: isError,
      status,
      ...(error ? { error } : {}),
      response_file: responseFile,
      evidence_ids: evidenceIds,
    };
    appendJsonLine(this.paths.actionLog, entry);
    this.collector.save();

    const byId = new Map(this.collector.all().map((e) => [e.id, e]));
    return {
      action_id: actionId,
      allowed: !refusal,
      is_error: isError,
      status,
      text,
      evidence: evidenceIds.map((id) => ({ id, type: byId.get(id)!.type, summary: byId.get(id)!.summary })),
    };
  }

  evidenceIndex() {
    return this.collector.all().map(({ id, type, action_id, summary }) => ({ id, type, action_id, summary }));
  }

  /** Closes the run. Waits for the action in progress; any action requested afterwards is rejected. */
  finish(extra: ManifestExtra = {}): Promise<void> {
    return this.exclusive(async () => {
      const checked = validateManifestExtra(extra); // throws before anything is closed
      this.finished = true;
      await this.close(checked);
    });
  }

  private async close(extra: ManifestExtra): Promise<void> {
    this.collector.save();
    // Hashes of the run artifacts as the harness closed them. The gate recomputes them, so any later
    // edit of the evidence index or the action log is detected.
    const integrity = {
      evidence_index_sha256: sha256(readFileSync(this.paths.evidenceIndex)),
      action_log_sha256: existsSync(this.paths.actionLog) ? sha256(readFileSync(this.paths.actionLog)) : null,
      instrument_events_sha256: existsSync(this.paths.instrumentEvents) ? sha256(readFileSync(this.paths.instrumentEvents)) : null,
    };
    writeJson(this.paths.manifest, {
      run_id: this.options.runId,
      charter_id: this.options.charterId,
      app_url: this.options.appUrl,
      started_at: this.startedAt,
      finished_at: new Date().toISOString(),
      actions: this.seq,
      step_budget: this.options.stepBudget,
      evidence_items: this.collector.all().length,
      browser: `chromium ${this.browser.version()}`,
      harness_version: HARNESS_VERSION,
      playwright_mcp_version: packageVersion('@playwright/mcp'),
      playwright_version: packageVersion('playwright'),
      allowed_tools: [...ALLOWED_TOOLS],
      network: { isolation: 'egress proxy plus blocking of other origins by URL', blocked_by_proxy: this.proxy?.blocked.length ?? 0 },
      // Caller-supplied metadata lives under its own key, so it can never replace a field the harness owns.
      ...(Object.keys(extra).length ? { extra } : {}),
      integrity,
    });
    await this.client.close();
    await this.browser.close();
    await this.proxy?.close();
  }

  private refusalReason(tool: string, args: Record<string, unknown>): string | null {
    if (this.seq > this.options.stepBudget) return `step budget of ${this.options.stepBudget} exhausted`;
    if (tool === AXE_TOOL) return null;
    if (!ALLOWED_TOOLS.has(tool)) return `tool "${tool}" is not on the allowlist`;
    if (tool === 'browser_navigate') {
      const url = String(args.url ?? '');
      let origin = '';
      try {
        origin = new URL(url).origin;
      } catch {
        return `invalid URL "${url}"`;
      }
      if (origin !== new URL(this.options.appUrl).origin) return `navigation outside the application under test (${origin})`;
    }
    return null;
  }

  /**
   * Playwright MCP writes page snapshots to files and returns a link to them.
   * The agent needs the snapshot itself, so the link is replaced by the file's content.
   */
  private inlineFileReferences(text: string): string {
    return text.replace(/\[Snapshot\]\(([^)]+\.yml)\)/g, (_m, file: string) => {
      const candidates = [resolve(file), join(this.options.runDir, 'mcp-output', basename(file))];
      const found = candidates.find((c) => existsSync(c));
      return found ? '```yaml\n' + readFileSync(found, 'utf8') + '\n```' : `[snapshot file not found: ${file}]`;
    });
  }
}

function packageVersion(name: string): string {
  try {
    return JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}
