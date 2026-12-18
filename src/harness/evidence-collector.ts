import type { BrowserContext, ConsoleMessage, Page, Request, Response } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendJsonLine, runPaths, sha256, writeJson, type EvidenceItem, type EvidenceType } from '../shared/run-files';

type PendingEvent = { type: EvidenceType; page_url: string; summary: string; detail: unknown };

/**
 * Deterministic evidence capture. No AI involved.
 *
 * It listens to the SAME browser context the MCP server drives, so everything the agent
 * causes in the browser (console errors, failed requests, page errors) is recorded
 * independently of what the agent says about it.
 */
/**
 * The page a request belongs to. Requests from a service worker have no frame, and the first request of a new
 * tab is issued before its frame exists: in both cases Playwright throws, and an event handler must not.
 */
export function pageUrlOf(req: Request): string {
  try {
    return req.frame().page()?.url() ?? '';
  } catch {
    const worker = req.serviceWorker();
    return worker ? `service worker ${worker.url()}` : '(no page yet)';
  }
}

export class EvidenceCollector {
  private readonly items: EvidenceItem[] = [];
  private pending: PendingEvent[] = [];
  /** HTTP status of every response received, by request: a "failed" request may already have its answer. */
  private readonly answered = new WeakMap<Request, number>();
  private seq = 0;
  private readonly paths;

  constructor(
    private readonly runId: string,
    runDir: string,
    private readonly context: BrowserContext,
  ) {
    this.paths = runPaths(runDir);
    mkdirSync(this.paths.evidenceDir, { recursive: true });
    context.on('console', (msg) => this.onConsole(msg));
    context.on('weberror', (err) =>
      this.pending.push({
        type: 'page_error',
        page_url: err.page()?.url() ?? '',
        summary: `Uncaught page error: ${err.error().message}`.slice(0, 300),
        detail: { message: err.error().message, stack: err.error().stack },
      }),
    );
    context.on('response', (res) => this.onResponse(res));
    context.on('requestfailed', (req) => this.onRequestFailed(req));
  }

  /** The page the agent is looking at: the most recently opened page of the context. */
  activePage(): Page | undefined {
    const pages = this.context.pages();
    return pages[pages.length - 1];
  }

  /**
   * Called by the harness after every agent action. Returns the IDs of the evidence it captured.
   *
   * The accessibility snapshot is taken from the MCP response the agent received, not generated here:
   * generating a second snapshot on the shared page replaces the element references Playwright MCP
   * assigned, and the agent's next click fails with "Ref not found" (found in proof-of-concept run poc-002).
   */
  async captureAfterAction(actionId: string, mcpResponseText = ''): Promise<string[]> {
    const page = this.activePage();
    if (page) await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => undefined);
    const ids: string[] = [];

    for (const event of this.drainPending()) {
      ids.push(this.add(event.type, actionId, event.page_url, event.summary, `${event.type}.json`, JSON.stringify(event.detail, null, 2)));
    }
    if (page && !page.isClosed()) {
      const png = await page.screenshot({ fullPage: true });
      ids.push(this.add('screenshot', actionId, page.url(), `Full-page screenshot after ${actionId}`, 'screenshot.png', png));
      const snapshot = mcpResponseText.match(/```yaml\n([\s\S]*?)\n```/)?.[1];
      if (snapshot) ids.push(this.add('a11y_snapshot', actionId, page.url(), `Accessibility snapshot returned to the agent by ${actionId}`, 'a11y.yml', snapshot));
    }
    return ids;
  }

  /** Runs axe-core on the active page and stores the violations as one evidence item. */
  async captureAxe(actionId: string | null): Promise<string[]> {
    const page = this.activePage();
    if (!page) return [];
    // @axe-core/playwright is typed against a newer playwright-core than the one Playwright MCP pins.
    // The Page API it uses is the same, so the cast is safe; only the type declarations differ.
    type AxePage = ConstructorParameters<typeof AxeBuilder>[0]['page'];
    const result = await new AxeBuilder({ page: page as unknown as AxePage }).analyze();
    const violations = result.violations.map((v) => ({
      rule: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.length,
      targets: v.nodes.slice(0, 5).map((n) => n.target.join(' ')),
    }));
    const summary =
      violations.length === 0
        ? 'axe-core: no violations'
        : `axe-core: ${violations.length} rule(s) violated: ` + violations.map((v) => `${v.rule} (${v.impact}, ${v.nodes} node(s))`).join('; ');
    return [this.add('axe_violations', actionId, page.url(), summary.slice(0, 500), 'axe.json', JSON.stringify(violations, null, 2))];
  }

  all(): EvidenceItem[] {
    return [...this.items];
  }

  save(): void {
    writeJson(this.paths.evidenceIndex, this.items);
  }

  private onConsole(msg: ConsoleMessage): void {
    if (msg.type() !== 'error' && msg.type() !== 'warning') return;
    this.pending.push({
      type: 'console',
      page_url: msg.page()?.url() ?? '',
      summary: `console.${msg.type()}: ${msg.text()}`.slice(0, 300),
      detail: { type: msg.type(), text: msg.text(), location: msg.location() },
    });
  }

  private onResponse(res: Response): void {
    this.answered.set(res.request(), res.status());
    if (res.status() < 400) return;
    const req = res.request();
    this.pending.push({
      type: 'http_error',
      page_url: pageUrlOf(req),
      summary: `HTTP ${res.status()} for ${req.method()} ${res.url()}`.slice(0, 300),
      detail: { method: req.method(), url: res.url(), status: res.status(), status_text: res.statusText() },
    });
  }

  /**
   * Answer statuses after which Chromium reports the request as a failed load (net::ERR_ABORTED) although the
   * page received the answer: the statuses that carry no body. Verified with npm run diagnose:network on the
   * Windows CI runner (Chromium 1243, 2026-12-18): 204, 205 and a 304 to a conditional request, in all three
   * network setups. 204 also on the Linux CI runner. Other statuses are added only after the same verification.
   */
  static readonly BODILESS_ABORT_STATUSES = [204, 205, 304];

  /** Records an event about the instrument, not the application. Kept in the run, never shown to the agent. */
  instrument(event: Record<string, unknown>): void {
    appendJsonLine(this.paths.instrumentEvents, { at: new Date().toISOString(), ...event });
  }

  /**
   * In the first pilot every successful DELETE (answered 204) was logged as failed, and the model took it as a
   * failed return. Such a report is kept in instrument-events.jsonl, with the original error, and is not
   * evidence of a failure. Any other failure is recorded as evidence, with the HTTP status if an answer had arrived.
   */
  private onRequestFailed(req: Request): void {
    const error = req.failure()?.errorText ?? 'unknown';
    const status = this.answered.get(req);
    if (status !== undefined && EvidenceCollector.BODILESS_ABORT_STATUSES.includes(status) && error.includes('ERR_ABORTED')) {
      this.instrument({
        kind: 'answer_reported_as_failed_load',
        classification: 'instrumental: the page received the answer; not presented to the agent',
        method: req.method(),
        url: req.url(),
        status_received: status,
        original_error: error,
        page_url: pageUrlOf(req),
      });
      return;
    }
    const after = status !== undefined ? `, after an HTTP ${status} answer` : '';
    this.pending.push({
      type: 'request_failed',
      page_url: pageUrlOf(req),
      summary: `Request failed: ${req.method()} ${req.url()} (${error}${after})`.slice(0, 300),
      detail: { method: req.method(), url: req.url(), error, ...(status !== undefined ? { status_received: status } : {}) },
    });
  }

  private drainPending(): PendingEvent[] {
    const events = this.pending;
    this.pending = [];
    return events;
  }

  private add(type: EvidenceType, actionId: string | null, pageUrl: string, summary: string, fileSuffix: string, content: string | Buffer): string {
    this.seq += 1;
    const id = `EV-${this.runId}-${this.seq}`;
    const file = join('evidence', `${id}.${fileSuffix}`);
    writeFileSync(join(this.paths.root, file), content);
    this.items.push({
      id,
      type,
      action_id: actionId,
      captured_at: new Date().toISOString(),
      page_url: pageUrl,
      summary,
      file,
      sha256: sha256(content),
    });
    return id;
  }
}
