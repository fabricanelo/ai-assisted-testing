import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { readJson, readJsonLines, runPaths, sha256, writeJson, type ActionLogEntry, type EvidenceItem } from '../shared/run-files';
import { formatErrors, validateAgentFinding, validateAgentOutput, validateProcessed } from '../shared/schemas';

export const GATE_VERSION = '0.3.0';

type CheckName = 'schema_valid' | 'run_identity' | 'has_evidence' | 'evidence_ids_exist' | 'evidence_integrity' | 'run_artifacts_intact' | 'steps_in_action_log';
type Check = { check: CheckName; passed: boolean; detail?: string };

export type GateReport = {
  run_id: string;
  gate_version: string;
  checked_at: string;
  output_parsed: boolean;
  output_schema_valid: boolean;
  output_schema_errors?: string;
  run_artifacts_intact: boolean;
  run_identity_ok: boolean;
  run_identity_detail?: string;
  run_artifacts_detail?: string;
  findings_total: number;
  findings_passed: number;
  findings_rejected: number;
  rejections_by_check: Record<CheckName, number>;
  processed_files: string[];
};

/**
 * Deterministic evidence gate. No AI involved.
 *
 * Reads the agent output exactly as the model wrote it, checks every finding against
 * the evidence index and the action log that the HARNESS wrote, and stores one processed
 * finding per agent finding. The model cannot influence the result: it never writes
 * the evidence index, the action log or the processed findings.
 */
export function runGate(runDir: string, agentOutputFile = runPaths(runDir).agentOutput): GateReport {
  const paths = runPaths(runDir);
  const manifest = existsSync(paths.manifest)
    ? readJson<{ run_id: string; charter_id: string; integrity?: { evidence_index_sha256: string; action_log_sha256: string | null } }>(paths.manifest)
    : null;
  const evidenceItems = readJson<EvidenceItem[]>(paths.evidenceIndex);
  const evidence = new Map(evidenceItems.map((e) => [e.id, e]));
  const runIntegrity = checkRunArtifacts(paths, manifest?.integrity);
  const fileIntegrity = new Map(evidenceItems.map((e) => [e.id, checkEvidenceFile(runDir, e)]));
  const actions = new Map(readJsonLines<ActionLogEntry>(paths.actionLog).map((a) => [a.id, a]));
  const checkedAt = new Date().toISOString();

  const raw = readFileSync(agentOutputFile, 'utf8');
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }

  const identity = checkRunIdentity(parsed, manifest);
  const runId = manifest?.run_id ?? String(parsed?.run_id ?? 'unknown-run');
  const charterId = manifest?.charter_id ?? String(parsed?.charter_id ?? 'unknown-charter');
  const report: GateReport = {
    run_id: runId,
    gate_version: GATE_VERSION,
    checked_at: checkedAt,
    output_parsed: parsed !== undefined,
    output_schema_valid: parsed !== undefined && validateAgentOutput(parsed),
    run_artifacts_intact: runIntegrity.passed,
    ...(runIntegrity.detail ? { run_artifacts_detail: runIntegrity.detail } : {}),
    run_identity_ok: identity.passed,
    ...(identity.detail ? { run_identity_detail: identity.detail } : {}),
    findings_total: 0,
    findings_passed: 0,
    findings_rejected: 0,
    rejections_by_check: { schema_valid: 0, run_identity: 0, has_evidence: 0, evidence_ids_exist: 0, evidence_integrity: 0, run_artifacts_intact: 0, steps_in_action_log: 0 },
    processed_files: [],
  };
  if (parsed !== undefined && !report.output_schema_valid) report.output_schema_errors = formatErrors(validateAgentOutput);
  // Root-level validity (run_id, charter_id, no extra top-level fields) is judged without the findings,
  // so one malformed finding does not fail the schema check of the others.
  const rootValid = parsed !== undefined && typeof parsed === 'object' && validateAgentOutput({ ...parsed, findings: [] });

  // Unparsable output: nothing can be split into findings. Counted at output level only.
  const findings: unknown[] = Array.isArray(parsed?.findings) ? parsed.findings : [];
  findings.forEach((finding, index) => {
    const checks = checkFinding(finding, evidence, fileIntegrity, runIntegrity, actions, rootValid, identity);
    const passed = checks.every((c) => c.passed);
    const processed = {
      id: `${runId}/F-${index + 1}`,
      run_id: runId,
      charter_id: charterId,
      agent_finding: finding,
      agent_finding_sha256: sha256(JSON.stringify(finding)),
      gate: { passed, checks, gate_version: GATE_VERSION, checked_at: checkedAt },
    };
    // Self-check: the gate's own output must match the processed-finding schema.
    if (!validateProcessed(processed)) throw new Error(`gate produced an invalid processed finding: ${formatErrors(validateProcessed)}`);

    const file = join('processed', `F-${index + 1}.json`);
    writeJson(join(runDir, file), processed);
    report.processed_files.push(file);
    report.findings_total += 1;
    if (passed) report.findings_passed += 1;
    else report.findings_rejected += 1;
    for (const c of checks) if (!c.passed) report.rejections_by_check[c.check] += 1;
  });

  writeJson(paths.gateReport, report);
  return report;
}

function checkFinding(
  finding: any,
  evidence: Map<string, EvidenceItem>,
  fileIntegrity: Map<string, string | null>,
  runIntegrity: { passed: boolean; detail?: string },
  actions: Map<string, ActionLogEntry>,
  rootValid: boolean,
  identity: { passed: boolean; detail?: string },
): Check[] {
  const checks: Check[] = [];

  // 1. Schema. The finding itself must be valid (a field the model does not own, such as a verdict,
  //    makes it invalid), and so must the root of the output it came in.
  const findingValid = validateAgentFinding(finding);
  checks.push({
    check: 'schema_valid',
    passed: findingValid && rootValid,
    detail: !findingValid ? formatErrors(validateAgentFinding) : !rootValid ? 'the root of the agent output is not schema-valid' : undefined,
  });

  // 2. The output belongs to this run and this charter (as recorded by the harness in the manifest).
  //    IDs that are well formed but name another run or charter mean the findings describe something else.
  checks.push({ check: 'run_identity', passed: identity.passed, detail: identity.detail });

  // 3. Every observation cites evidence.
  const observed: any[] = Array.isArray(finding?.observed) ? finding.observed : [];
  const uncited = observed.filter((o) => !Array.isArray(o?.evidence_ids) || o.evidence_ids.length === 0);
  checks.push({
    check: 'has_evidence',
    passed: observed.length > 0 && uncited.length === 0,
    detail: observed.length === 0 ? 'no observations' : uncited.length ? `${uncited.length} observation(s) without evidence` : undefined,
  });

  // 4. Every cited evidence ID exists in the harness's evidence index.
  const cited = observed.flatMap((o) => (Array.isArray(o?.evidence_ids) ? o.evidence_ids : []));
  const missing = cited.filter((id: unknown) => typeof id !== 'string' || !evidence.has(id));
  checks.push({
    check: 'evidence_ids_exist',
    passed: cited.length > 0 && missing.length === 0,
    detail: missing.length ? `unknown evidence: ${missing.join(', ')}` : cited.length === 0 ? 'no evidence cited' : undefined,
  });

  // 5. Every cited evidence file is unchanged since capture: its SHA-256 matches the hash the
  //    harness recorded in the evidence index.
  const tampered = cited
    .filter((id: unknown) => typeof id === 'string' && evidence.has(id))
    .map((id: string) => [id, fileIntegrity.get(id)] as const)
    .filter(([, problem]) => problem !== null);
  checks.push({
    check: 'evidence_integrity',
    passed: cited.length > 0 && tampered.length === 0 && missing.length === 0,
    detail: tampered.length ? tampered.map(([id, problem]) => `${id}: ${problem}`).join('; ') : missing.length || cited.length === 0 ? 'nothing verifiable cited' : undefined,
  });

  // 6. The evidence index and the action log themselves are unchanged since the harness closed the run.
  checks.push({ check: 'run_artifacts_intact', passed: runIntegrity.passed, detail: runIntegrity.detail });

  // 7. Every reproduction step points to an action the harness actually executed successfully.
  //    A step that cites a refused or failed action describes something that did not happen
  //    (found in proof-of-concept run poc-002, where a failed click was nearly reported as a real one).
  const steps: any[] = Array.isArray(finding?.reproduction_steps) ? finding.reproduction_steps : [];
  const badSteps = steps.filter((s) => {
    const action = actions.get(s?.action_log_ref);
    return !action || !action.allowed || action.is_error;
  });
  checks.push({
    check: 'steps_in_action_log',
    passed: steps.length > 0 && badSteps.length === 0,
    detail: badSteps.length ? `steps not in the action log, refused or failed: ${badSteps.map((s) => s?.action_log_ref).join(', ')}` : steps.length === 0 ? 'no steps' : undefined,
  });

  return checks.map((c) => (c.detail === undefined ? { check: c.check, passed: c.passed } : c));
}

/** The agent output must name the run and the charter the harness recorded in the run manifest. */
function checkRunIdentity(parsed: any, manifest: { run_id?: string; charter_id?: string } | null): { passed: boolean; detail?: string } {
  if (!manifest?.run_id || !manifest?.charter_id) return { passed: false, detail: 'the run manifest has no run_id or charter_id, so the output cannot be tied to this run' };
  const problems: string[] = [];
  if (parsed?.run_id !== manifest.run_id) problems.push(`run_id ${JSON.stringify(parsed?.run_id)} does not match the run manifest ("${manifest.run_id}")`);
  if (parsed?.charter_id !== manifest.charter_id) problems.push(`charter_id ${JSON.stringify(parsed?.charter_id)} does not match the run manifest ("${manifest.charter_id}")`);
  return problems.length ? { passed: false, detail: problems.join('; ') } : { passed: true };
}

/** Recomputes the hash of one evidence file. Returns null when it matches, or the reason it does not. */
function checkEvidenceFile(runDir: string, item: EvidenceItem): string | null {
  if (!item.file) return 'no file recorded for this evidence';
  const root = resolve(runDir);
  const path = resolve(root, item.file);
  if (!path.startsWith(root + sep)) return 'evidence file path points outside the run directory';
  if (!existsSync(path)) return 'evidence file is missing';
  return sha256(readFileSync(path)) === item.sha256 ? null : 'SHA-256 does not match the hash recorded at capture';
}

/** Compares the evidence index and action log with the hashes the harness wrote into the manifest. */
function checkRunArtifacts(
  paths: ReturnType<typeof runPaths>,
  integrity: { evidence_index_sha256: string; action_log_sha256: string | null } | undefined,
): { passed: boolean; detail?: string } {
  if (!integrity) return { passed: false, detail: 'the run manifest has no integrity hashes, so the run artifacts cannot be verified' };
  const problems: string[] = [];
  if (sha256(readFileSync(paths.evidenceIndex)) !== integrity.evidence_index_sha256) problems.push('evidence index changed after the run');
  const log = existsSync(paths.actionLog) ? sha256(readFileSync(paths.actionLog)) : null;
  if (log !== integrity.action_log_sha256) problems.push('action log changed after the run');
  return problems.length ? { passed: false, detail: problems.join('; ') } : { passed: true };
}
