import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** File layout of one run. Every component reads and writes through these paths. */
export function runPaths(runDir: string) {
  return {
    root: runDir,
    manifest: join(runDir, 'run-manifest.json'),
    actionLog: join(runDir, 'action-log.jsonl'),
    evidenceIndex: join(runDir, 'evidence-index.json'),
    /** Events about the instrument itself (not about the application), kept for audit and never shown to the agent. */
    instrumentEvents: join(runDir, 'instrument-events.jsonl'),
    evidenceDir: join(runDir, 'evidence'),
    mcpResponsesDir: join(runDir, 'mcp-responses'),
    agentOutput: join(runDir, 'agent-output.json'),
    processedDir: join(runDir, 'processed'),
    gateReport: join(runDir, 'gate-report.json'),
    reviewDir: join(runDir, 'review'),
  };
}

export type EvidenceType =
  | 'screenshot'
  | 'a11y_snapshot'
  | 'console'
  | 'page_error'
  | 'http_error'
  | 'request_failed'
  | 'axe_violations';

/** One item of deterministic evidence. Written by the harness only, never by the model. */
export type EvidenceItem = {
  id: string; // EV-<run>-<seq>
  type: EvidenceType;
  action_id: string | null; // action that produced it, or null for run-level evidence
  captured_at: string;
  page_url: string;
  summary: string; // short, factual, shown to the agent
  file?: string; // relative to the run directory
  sha256: string; // of the file, or of the summary when there is no file
};

/** One entry of the action log. Written by the harness only. */
export type ActionLogEntry = {
  id: string; // ACT-<seq>
  seq: number;
  started_at: string;
  duration_ms: number;
  tool: string;
  arguments: Record<string, unknown>;
  allowed: boolean;
  is_error: boolean;
  /** executed: ran (the tool may still report an error); refused: blocked by harness policy; failed: the harness hit an exception. */
  status?: 'executed' | 'refused' | 'failed';
  /** Present when status is "failed": where it failed and the exception, as recorded by the harness. */
  error?: { phase: 'execution' | 'evidence_capture'; name: string; message: string };
  response_file?: string;
  evidence_ids: string[];
};

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function appendJsonLine(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(value) + '\n');
}

export function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T);
}
