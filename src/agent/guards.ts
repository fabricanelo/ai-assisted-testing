/**
 * Safeguards between the model and the harness (agent 0.3).
 *
 * pilot-02 showed four failure patterns that had nothing to do with the application under test: element refs
 * sent as "[ref=e8]" (one session never logged in), the same tool error repeated a dozen times, relative URLs
 * refused by the harness, and findings that quoted text their evidence did not contain or repeated a finding
 * already recorded. Each function here handles one of them. None knows anything about a particular application:
 * they work on the snapshot, the URL and the evidence the session itself produced, and none weakens the
 * harness's own checks (allowlist, origin, step budget), which still run on whatever is sent.
 */

// ---------------------------------------------------------------------------------------------------------------
// 1. Element references against the current snapshot

/** Argument keys that name an element of the page, at the top level or inside a list of form fields. */
const TARGET_KEYS = ['target', 'ref', 'startTarget', 'endTarget', 'startRef', 'endRef'];

export type TargetFix = { field: string; original: string; normalized: string; how: 'syntax' | 'role_name' };
export type TargetCheck = { args: Record<string, unknown>; fixes: TargetFix[]; problem?: string };

/** The refs that the snapshot shows, e.g. e8 or f12e16. */
export function snapshotRefs(snapshot: string): Set<string> {
  return new Set([...snapshot.matchAll(/\[ref=([A-Za-z0-9_-]+)\]/g)].map((m) => m[1]));
}

/** "[ref=e8]", "ref=e8", "[e8]" and "e8" all name the ref e8. */
const REF_WRAPPED = /^\[?\s*(?:ref\s*[=:]\s*)?([A-Za-z0-9_-]+)\s*\]?$/;
const ROLE_NAME = /^([a-z]+)\s+"([^"]*)"$/i;
/** What a snapshot ref looks like: e8, f12e16. */
const REF_LIKE = /^[a-z]{0,3}\d*e\d+$/i;

function checkOne(value: string, refs: Set<string>, snapshot: string): { ref?: string; how?: TargetFix['how']; problem?: string } {
  if (!snapshot) {
    // Nothing to check against yet: only the wrapping is removed, and the browser judges the ref.
    const m = value.trim().match(/^\[\s*ref\s*[=:]\s*([A-Za-z0-9_-]+)\s*\]$|^ref\s*[=:]\s*([A-Za-z0-9_-]+)$/);
    const ref = m?.[1] ?? m?.[2];
    return ref ? { ref, how: 'syntax' } : {};
  }
  if (refs.has(value)) return {};
  const v = value.trim();
  const wrapped = /^\[|^ref\s*[=:]/i.test(v) ? v.match(REF_WRAPPED)?.[1] : undefined;
  const token = wrapped ?? (REF_LIKE.test(v) ? v : undefined);
  if (token && refs.has(token)) return { ref: token, how: 'syntax' };
  if (token) return { problem: `ref "${token}" is not in the latest page snapshot` };
  const rn = v.match(ROLE_NAME);
  if (rn) {
    const [, role, name] = rn;
    const lines = [...snapshot.matchAll(/^\s*- ([a-z]+) "((?:[^"\\]|\\.)*)"[^\n]*?\[ref=([A-Za-z0-9_-]+)\]/gim)];
    const hits = lines.filter((m) => m[1].toLowerCase() === role.toLowerCase() && m[2] === name).map((m) => m[3]);
    if (hits.length === 1) return { ref: hits[0], how: 'role_name' };
    if (hits.length > 1) return { problem: `${role} "${name}" matches ${hits.length} elements (${hits.slice(0, 5).join(', ')}); use the ref of the one you mean` };
    return { problem: `no ${role} named "${name}" in the latest page snapshot` };
  }
  // Anything else (a selector such as "body") is the browser's to accept or refuse, as before.
  return {};
}

/**
 * Accepts e8, [ref=e8] and ref=e8 for a ref present in the current snapshot, and role "name" when exactly one
 * element of the snapshot has that role and name. A ref that is not in the snapshot, and a role "name" that
 * matches no element or several, are not executed: the caller returns `problem` to the model with guidance.
 * Other values (selectors) and, before the first snapshot, everything but the wrapping go to the browser as before.
 */
export function normalizeTargets(args: Record<string, unknown>, snapshot: string): TargetCheck {
  const refs = snapshotRefs(snapshot);
  const fixes: TargetFix[] = [];
  const problems: string[] = [];
  const fix = (obj: Record<string, unknown>, path: string): Record<string, unknown> => {
    const out = { ...obj };
    for (const key of TARGET_KEYS) {
      const value = obj[key];
      if (typeof value !== 'string') continue;
      const r = checkOne(value, refs, snapshot);
      if (r.problem) problems.push(`${path}${key}: ${r.problem}`);
      else if (r.ref && r.how) {
        out[key] = r.ref;
        fixes.push({ field: `${path}${key}`, original: value, normalized: r.ref, how: r.how });
      }
    }
    return out;
  };
  let out = fix(args, '');
  if (Array.isArray(args.fields)) {
    out = { ...out, fields: args.fields.map((f, i) => (f && typeof f === 'object' ? fix(f as Record<string, unknown>, `fields[${i}].`) : f)) };
  }
  return problems.length ? { args, fixes: [], problem: problems.join('; ') } : { args: out, fixes };
}

export function targetGuidance(problem: string): string {
  return (
    `Not executed: ${problem}. Pass the ref exactly as the latest snapshot shows it after "ref=" (for example e8 or f3e16), ` +
    'without brackets. If the page may have changed, call browser_snapshot without a target and use a ref from it.'
  );
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Repeated tool errors

/** The same error, whatever the refs and numbers in it: tool plus the first error line, generalized. */
export function errorSignature(tool: string, text: string): string {
  const line = (text.match(/### Error\s*\n([^\n]+)/)?.[1] ?? text.split('\n').find((l) => l.trim()) ?? '').trim();
  return `${tool}|${line.replace(/\b[a-z]{0,3}\d*e\d+\b/gi, '<ref>').replace(/\d+/g, '#').slice(0, 200)}`;
}

export class ErrorTracker {
  private readonly counts = new Map<string, number>();
  private readonly recovered = new Set<string>();
  readonly stats = { errors: 0, repeated_notices: 0, recovery_snapshots: 0 };

  /** Counts one error; says whether to warn the model (second time) or to take a recovery snapshot (third, once). */
  add(signature: string): 'none' | 'notice' | 'recover' {
    this.stats.errors += 1;
    const n = (this.counts.get(signature) ?? 0) + 1;
    this.counts.set(signature, n);
    if (n === 2) {
      this.stats.repeated_notices += 1;
      return 'notice';
    }
    if (n >= 3 && !this.recovered.has(signature)) {
      this.recovered.add(signature);
      this.stats.recovery_snapshots += 1;
      return 'recover';
    }
    return 'none';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Relative URLs

/**
 * Resolves a relative URL (/loans, loans, ?page=2) against the current page, or the application URL when the
 * current page is elsewhere, and only when the result stays on the application's origin. Absolute URLs,
 * protocol-relative ones (//host), backslash tricks, control characters and schemes such as javascript: or
 * data: are returned unchanged: the harness refuses them as before.
 */
export function resolveAppUrl(url: string, appUrl: string, currentUrl: string): { url: string; resolved: boolean } {
  const unchanged = { url, resolved: false };
  if (!url || url !== url.trim() || /[\u0000-\u001f\u007f\\]/.test(url)) return unchanged;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) return unchanged;
  const app = new URL(appUrl);
  let base = appUrl;
  try {
    if (currentUrl && new URL(currentUrl).origin === app.origin) base = currentUrl;
  } catch {
    // keep the application URL
  }
  try {
    const out = new URL(url, base);
    return out.origin === app.origin ? { url: out.href, resolved: true } : unchanged;
  } catch {
    return unchanged;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 4. Findings: cited IDs, quoted text and duplicates

export type FindingInput = {
  title?: unknown;
  observed?: { statement?: unknown; evidence_ids?: unknown }[];
  reproduction_steps?: { action_log_ref?: unknown }[];
};

export type EvidenceLookup = {
  /** Evidence type, or undefined when the session has no such ID. */
  typeOf(id: string): string | undefined;
  hasAction(id: string): boolean;
  /** Text the evidence and the action that captured it returned; null when there is none to check. */
  textOf(id: string): string | null;
};

export type RecordedFinding = { id: string; title: string; evidence_ids: string[] };
export type FindingRejection = 'unknown_evidence' | 'unknown_action' | 'quote_not_in_evidence' | 'possible_duplicate';
export type FindingCheck = { ok: true; similarTitle?: string } | { ok: false; reason: FindingRejection; message: string };

/** Evidence of one failure event: a recorded error, not a page snapshot that shows many things at once. */
const EVENT_TYPES = new Set(['http_error', 'page_error', 'console', 'request_failed']);

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

type Quote = { text: string; at: number };

function quotes(statement: string): Quote[] {
  const s = statement.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"');
  const found = [...s.matchAll(/"([^"\n]{2,160})"/g), ...s.matchAll(/(?<![A-Za-z0-9])'([^'\n]{2,160}?)'(?![A-Za-z0-9])/g)].map((m) => ({ text: m[1].trim().replace(/[.,;:]+$/, ''), at: m.index ?? 0 }));
  const seen = new Set<string>();
  return found.filter((q) => q.text.length >= 2 && !seen.has(q.text) && seen.add(q.text));
}

/** Text the statement presents as literal: between double quotes, or between single quotes that are not apostrophes. */
export function quotedFragments(statement: string): string[] {
  return quotes(statement).map((q) => q.text);
}

/**
 * Words that put a quote in the past, the expected or the negative: "instead of 'Loans: 1'", "should show 'X'",
 * "from '2 of 2' to …", "does not show 'X'". Such a quote is not something the cited evidence must show.
 */
const NOT_OBSERVED = /(?:\b(?:instead of|rather than|expect(?:ed|ing|s)?|should|would|must|not|never|no longer|from)|n't)(?:\s+[\w-]+){0,2}\s*$/i;

/** The quoted text a statement presents as observed, which its cited evidence must contain. */
export function assertedQuotes(statement: string): string[] {
  const s = statement.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"');
  return quotes(statement)
    .filter((q) => !NOT_OBSERVED.test(s.slice(Math.max(0, q.at - 40), q.at)))
    .map((q) => q.text);
}

const words = (s: string) => new Set(norm(s).split(/[^a-z0-9]+/).filter((w) => w.length > 2));
const jaccard = <T>(a: Set<T>, b: Set<T>) => {
  if (!a.size && !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
};

export function checkFinding(finding: FindingInput, recorded: RecordedFinding[], ev: EvidenceLookup): FindingCheck {
  const observed = Array.isArray(finding.observed) ? finding.observed : [];
  const cited = [...new Set(observed.flatMap((o) => (Array.isArray(o.evidence_ids) ? o.evidence_ids.map(String) : [])))];
  const unknownEv = cited.filter((id) => ev.typeOf(id) === undefined);
  if (unknownEv.length) {
    return { ok: false, reason: 'unknown_evidence', message: `${unknownEv.join(', ')} ${unknownEv.length > 1 ? 'are' : 'is'} not evidence of this session. Cite only EV-… IDs that a tool result gave you.` };
  }
  const steps = Array.isArray(finding.reproduction_steps) ? finding.reproduction_steps : [];
  const unknownAct = [...new Set(steps.map((s) => String(s.action_log_ref ?? '')))].filter((id) => !ev.hasAction(id));
  if (unknownAct.length) {
    return { ok: false, reason: 'unknown_action', message: `${unknownAct.join(', ')} ${unknownAct.length > 1 ? 'are' : 'is'} not an action of this session. Cite only ACT-… IDs that a tool result gave you.` };
  }

  for (const o of observed) {
    const statement = String(o.statement ?? '');
    const ids = Array.isArray(o.evidence_ids) ? o.evidence_ids.map(String) : [];
    const texts = ids.map((id) => ev.textOf(id)).filter((t): t is string => t !== null);
    if (!texts.length) continue; // only images cited: nothing to compare the quotes with
    const haystack = norm(texts.join('\n'));
    const missing = assertedQuotes(statement).filter((q) => !haystack.includes(norm(q)));
    if (missing.length) {
      return {
        ok: false,
        reason: 'quote_not_in_evidence',
        message: `the statement quotes ${missing.map((q) => `"${q}"`).join(', ')}, which the evidence it cites (${ids.join(', ')}) does not contain. Quote only what the cited evidence shows, cite the evidence that shows it, or describe it without quotes (quoted expected or earlier values, after words such as "instead of" or "from", are not checked).`,
      };
    }
  }

  const mine = new Set(cited);
  for (const f of recorded) {
    const theirs = new Set(f.evidence_ids);
    const sharedEvents = [...mine].filter((id) => theirs.has(id) && EVENT_TYPES.has(ev.typeOf(id) ?? ''));
    if (jaccard(mine, theirs) >= 0.5 || sharedEvents.length) {
      const why = sharedEvents.length ? `the same recorded error (${sharedEvents.join(', ')})` : `mostly the same evidence (${[...mine].filter((id) => theirs.has(id)).join(', ')})`;
      return {
        ok: false,
        reason: 'possible_duplicate',
        message: `it cites ${why} as ${f.id} ("${f.title.slice(0, 80)}"). If it is the same problem, do not record it again. If it is a different problem, cite the evidence that shows the difference.`,
      };
    }
  }
  const title = words(String(finding.title ?? ''));
  const similar = recorded.find((f) => jaccard(title, words(f.title)) >= 0.6);
  return similar ? { ok: true, similarTitle: similar.id } : { ok: true };
}
