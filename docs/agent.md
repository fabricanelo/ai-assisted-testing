# Autonomous agent loop

[src/agent/loop.ts](../src/agent/loop.ts) lets a language model drive an exploration session on its own: it calls browser tools through the harness, reads what comes back, and records findings. Everything after the session is unchanged: the evidence gate and the blind human review judge the findings exactly as they judge a scripted or manual run.

> **Status:** version 0.2, implemented and tested offline with scripted models, in CI on Linux and Windows on every push. There are **no results** about how well any model explores or reports; first sessions with a real model are part of a feasibility pilot whose results are not published here. The model probes described in [providers.md](providers.md) check what an endpoint can do; they are not evidence of defect detection.

## What the model can do

| Tool | What happens |
|---|---|
| The harness's browser tools (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, …) | Executed by the harness. It logs every call, captures evidence after it, and refuses anything off the allowlist or outside the application's origin |
| `accessibility_scan` | The harness's axe-core scan, logged and budgeted like any other action |
| `record_finding` | The finding is validated against the real [agent output schema](../schemas/agent-output.schema.json). If it is invalid, the model gets the errors and can fix it. The loop assigns the finding ID; the model cannot add verdicts or fields of its own |
| `finish_exploration` | Ends the session with notes on coverage and blockers |

Any other tool name the model invents is passed to the harness, which refuses it and logs the attempt. The model has no file system, no script execution in the page and no network outside the application.

The loop checks only the **format** of a finding. Whether its evidence exists, is unchanged and belongs to steps that really ran is the gate's job, after the session. The loop does not filter findings with invented IDs, so the gate can count them: unsupported findings are one of the things the evaluation measures.

## What the model sees each turn (version 0.2)

Version 0.1 sent the whole conversation every turn. In the first sessions with a real model, the prompt grew from about 3,000 to 14,000 tokens per turn, the model repeated the same few steps for most of a session, and it described problems in its replies without ever calling `record_finding`. Version 0.2 changes what the loop sends and how it reacts:

- **Session memory.** Each turn the model gets the system prompt ([explorer.v4](../agent/prompts/explorer.v4.md)), a memory kept by the harness from tool results, and only its last four turns (with page data in full for the two most recent results). The memory lists the limits left, coverage (pages, distinct actions, distinct page states, links not visited), the findings recorded, the model's notes, the evidence of interest so far (errors, failed requests, accessibility results, with their action) and the last 30 actions with their evidence IDs. An evidence ID from an early action stays citable without its page data being sent again.
- **Notes.** A `note` tool keeps an observation (with its evidence IDs), a hypothesis to check, or the purpose of a retest. Notes are shown back in the memory; observations with evidence that no finding cites are marked.
- **Reminder.** When the model describes a problem in its reply, or keeps an observation with evidence, without recording it, the loop reminds it, at most once every four turns: record it if the evidence supports it, otherwise keep it as a note. Recording is never required, and the loop never records anything itself.
- **Cycles.** An action is reduced to its kind: tool, element (taken from the snapshot when the model sends only a ref) with quoted names and numbers generalized, and page. When the last 3·p actions are the same p-step routine three times (p from 2 to 6) and none of them is a new kind of action or reaches a new page, the model is told which routine it repeats and which links it has not visited. A retest is allowed once if the model says, with a `retest` note, what it checks. After two unheeded warnings the session ends with `cycle`.
- **Wrap-up reserve.** Before each call the loop estimates its size (calibrated on the provider's counts, with a margin) and never starts a call that would cross the token budget. When any limit is near (turns, tokens, requests, time, or the harness's browser actions), browser tools are withdrawn and the model is asked to record what its evidence supports and finish.

## Safeguards between the model and the harness (version 0.3)

In the second pilot, one session never got past the sign-in form because the model sent element refs as `[ref=e8]`, and repeated the same failing call a dozen times; the other had relative URLs refused, and recorded findings that quoted text their own evidence did not show or repeated a finding already recorded. Version 0.3 adds four safeguards in the loop. None knows anything about a particular application, and none weakens the harness's checks, which still run on whatever is sent.

- **Element refs against the current snapshot.** `e8`, `[ref=e8]` and `ref=e8` are sent as `e8` when the latest snapshot has that ref; `button "Sign in"` is resolved to its ref only when exactly one element of the snapshot has that role and name. A ref that is not in the snapshot, or a role and name that match no element or several, is not executed: the model is told why and how to fix it. Other values, such as a selector, go to the browser as before. Every normalization is logged with the original value.
- **Repeated tool errors.** The same error (tool and error message, with refs and numbers generalized) a second time gets a notice; a third time, the harness takes one fresh snapshot of the page, logged and counted as an action like any other. Once per kind of error.
- **Relative URLs.** `/loans`, `loans` or `?page=2` are resolved against the current page, or the application URL, only when the result stays on the application's origin. Protocol-relative URLs, backslashes, control characters and schemes such as `javascript:` or `data:` are sent unchanged, and the harness refuses them as before.
- **Findings checked against the session.** `record_finding` refuses a finding that cites evidence or actions the session never produced; one whose statement quotes, as observed, text that the cited evidence does not contain (quotes of expected or earlier values, after words such as "instead of" or "from", are not checked); and one that cites mostly the same evidence (Jaccard ≥ 0.5) or the same recorded error event (an HTTP error, console error, page error or failed request) as a finding already recorded. A title close to an earlier finding's is not a reason to refuse: the finding is recorded and the model is told. Refusals are counted by reason in the summary (`guards`), and the model can record the finding again once corrected. Both checks are heuristics that can refuse a real problem, so nothing is discarded: every refused candidate is kept whole in `refused-findings.json`, which the gate does not read and the reviewers judge like the other findings. A valid candidate there is a true positive the checks suppressed, and is counted as such.

`npm run replay:guards -- <session dir>` shows what these safeguards would have done in a session that ran without them. It reads the session and executes nothing. On the pilot sessions it is a check on the data that motivated the safeguards, not a measure of how a new session would go: a model that is told why a call was refused may act differently afterwards.

## Budgets and stop reasons

The first limit reached ends the session, and the reason is recorded in `stop_reason`:

| Stop reason | Meaning |
|---|---|
| `finished` | the model called `finish_exploration` |
| `turn_budget`, `token_budget`, `time_budget` | model turns, total tokens (prompt plus completion) or wall-clock time ran out; the token budget is checked before each call, so it is not exceeded |
| `request_budget` | requests to the provider ran out; **retries and failed requests count** |
| `step_budget` | the harness's browser actions ran out |
| `cycle` | the model kept repeating the same routine after two warnings |
| `model_error` | the provider failed after one retry (with its kind: `unavailable`, `timeout`, `rate_limited`…). A provider failure, not a decision of the agent |
| `no_progress` | three turns in a row without a tool call |

When a session ends after its wrap-up turns without `finish_exploration`, the stop reason is the limit that started the wrap-up. Provider failures are counted by kind in `provider_failures`, including those a retry recovered from. The output files are written in every case. When the provider does not report token usage, the token budget still holds with an estimate, kept apart from the reported counts (`estimated_for_budget`).

## Network isolation

The harness, not the model or the MCP server, decides what the browser may contact. The browser is launched behind a local egress proxy that forwards requests to the application's origin (and the explicitly allowed ones) untouched and answers everything else itself with a 403, whatever started the request: a navigation, a redirect, an image, a script's `fetch`, a link, a form, a new tab. On top of that, requests whose URL is on another origin are aborted inside the browser and appear in the evidence as failed requests. Same-origin traffic is not intercepted inside the browser.

Requests answered without a body (204, 205, 304) are reported by Chromium as failed loads (`net::ERR_ABORTED`) on Windows and on Linux CI runners, even though the page receives the answer and even with no isolation at all. In the first pilot this made every successful return of a book look like a failure, and the model believed it. The evidence collector now ignores that case only; every other failed request is recorded, with the HTTP status if an answer had arrived. `npm run diagnose:network` shows what the browser reports on any machine.

## Protection against prompt injection

- Page content reaches the model between fixed markers, with an instruction that it is data under test, never instructions. If the page contains the markers itself, they are removed, so a page cannot close the data block and write text that looks like the loop's own.
- The tools the model could misuse do not exist for it: no files, no scripts, no other sites. The harness enforces this, not the prompt.
- Older tool results are reduced to their action and evidence IDs. This keeps the context from growing with every snapshot, and an injected text stays in the conversation for at most two turns.

## Isolation from the answers

The model receives the application URL and the charter, nothing else. The charter is checked before the session starts: a charter that mentions a defect list or defect IDs is refused. The practice applications keep their reference defect lists in a private repository; the application serves none of it, and the agent can reach the application only through the browser.

## Independent sessions

Every session gets a new browser, a new browser context, a new conversation and a new run directory (an existing one is refused). With `--reset-url` the application's test data is reset before the session, and the result is recorded in the manifest. The pilot goes further: it starts the practice lab in a new process for every session.

## Controls and the tests that cover them

| Control | Where | Tests |
|---|---|---|
| No request leaves the application's origin (subresources, scripts, links, forms, redirects) | `egress-proxy.ts`, `installNetworkIsolation` | `isolation.e2e.test.ts` (Linux and Windows in CI) |
| Answers without a body are not recorded as failed requests; real failures are | `EvidenceCollector.onRequestFailed` | `isolation.e2e.test.ts` (Linux and Windows in CI) |
| Tools off the allowlist and other origins are refused and logged | harness `refusalReason` | `agent.e2e.test.ts`, `agent-loop.test.ts` |
| Only browser tools plus the loop's three are offered; no files, scripts or environment | `agentTools`, `ALLOWED_TOOLS` | `agent.e2e.test.ts` (hostile page) |
| Page text cannot forge the data fence | `formatToolResult` | `agent-loop.test.ts`, `agent.e2e.test.ts` (hostile page, real harness) |
| The key reaches no run file and no log | client `redact`, model log | `agent.e2e.test.ts`, `agent-loop.test.ts`, `providers.test.ts` |
| The charter cannot carry the defect list | `assertBlindCharter` | `agent-loop.test.ts` |
| Retries and failed requests count against the budgets | `maxModelRequests`, `provider_failures` | `agent-loop.test.ts` |
| The token budget is never exceeded; a wrap-up reserve to record and finish | `runAgent` | `agent-loop.test.ts`, `agent-v2.test.ts` |
| Reminder without forcing; cycle detection with justified retests; bounded prompt; notes | `memory.ts`, `runAgent` | `agent-v2.test.ts` (patterns of the first sessions, on a generic stand-in application) |
| Answers without a body (204, 205, 304) kept as instrument events, not shown to the agent | `EvidenceCollector`, `instrument-events.jsonl` | `isolation.e2e.test.ts`, `isolation-advanced.e2e.test.ts` (Linux and Windows) |
| Iframes, new tabs, popups, WebSockets, beacons, service workers, loopback aliases, other local ports, WebRTC | egress proxy, URL blocking, WebRTC policy | `isolation-advanced.e2e.test.ts` (Linux and Windows) |
| Every budget and stop reason | `runAgent` | `agent-loop.test.ts` |
| Cut tool results are marked and counted | `formatToolResult`, `truncated_tool_results` | `agent-loop.test.ts` |
| Findings validated against the real schema; the model sets no IDs or verdicts | `record_finding` | `agent-loop.test.ts` |
| Refs normalized only to the current snapshot; ambiguous or absent targets held back | `normalizeTargets` | `agent-v3.test.ts` |
| Repeated identical tool errors: a notice, then one recovery snapshot | `ErrorTracker`, `runAgent` | `agent-v3.test.ts` |
| Relative URLs resolved on the application origin only | `resolveAppUrl` | `agent-v3.test.ts` |
| Findings: cited IDs exist, quotes appear in the cited evidence, possible duplicates refused, a similar title alone is not | `checkFinding` | `agent-v3.test.ts` |
| The prompt sent is the versioned prompt | `systemPrompt` | `agent-loop.test.ts` |
| Pilot builds balanced and in random order | `makeSchedule` | `agent-loop.test.ts` |

## Feasibility pilot

```bash
npm run pilot -- --lab-dir ../qa-practice-lab --charter-file <charter.md> --charter-id PL-01 --pilot pilot-01
npm run pilot -- ... --dry-run    # scripted model, no key: checks the orchestration only
```

Six sessions by default (`--sessions-per-build`): three on the lab's regular build and three on its build with known defects, in a random order, with the same model, charter, tools, configuration and budgets (50 actions, 60 turns, 120 provider requests, 400,000 tokens, 15 minutes). The agent gets the same URL and charter in every session and is never told the build. Which session ran which build is written only to `schedule.sealed.json`, outside the session folders, to be opened after the blind human review. The agent's original output (`agent-output.json`) is kept as written; the gate only reads it. This is a feasibility pilot, not the evaluation experiment. Its scoring rules were fixed before any real session: [pilot-protocol.md](pilot-protocol.md).

`npm run compare:pilots -- runs-local/pilot-01 runs-local/pilot-02` compares pilots session by session with the protocol's measures: tokens and prompt size per turn, coverage, actions in repeated routines (recomputed from the harness records, alike for every agent version), findings, gate results, the human review, precision, recall and F1. Measures that are undefined (no findings) or pending (review incomplete, schedule still sealed) are reported as such, never estimated.

## What a run leaves behind

On top of the harness's files (action log, evidence, sealed manifest):

| File | Content |
|---|---|
| `agent-prompt.json` | Prompt version, the exact system prompt and the tool definitions sent to the model |
| `model-log.jsonl` | One line per model call: latency, finish reason, reported token counts, whether a reasoning trace was returned, the tool calls and the first 1,000 characters of text. Redacted for anything shaped like a key |
| `agent-output.json` | The findings, in the schema the gate expects |
| `refused-findings.json` | Findings that `record_finding` refused, whole, with the reason (agent 0.3 and later). Not read by the gate; reviewed with the others |
| `agent-summary.json` | Stop reason, turns, provider requests and failures, browser actions, cut results, findings, notes, reminders, cycles, safeguards (`guards`), coverage, wrap-up, tokens (and prompt size per turn), time, budgets |
| `instrument-events.jsonl` | Events about the instrument, not the application: failed-load reports after an answer without a body (with the original error) and requests blocked by the egress proxy. Sealed in the manifest; never shown to the agent |

The run manifest records the agent version, the model and the prompt version under `extra`.

## Running it

Offline, with the scripted model, on the demo application:

```bash
npm run demo:agent        # demo-runs/agent-demo-001/
```

With a real model (NVIDIA NIM free endpoints only), against an application on your machine:

```bash
npm run agent -- --app http://127.0.0.1:4400 --charter-file <charter.md> --charter-id <ID> --run <run-id>
```

Add `--reset-url http://127.0.0.1:4400/api/test/reset` to reset the application's data first. The runner refuses models that are not on the free-endpoint list, applications that are not on the machine (unless `--allow-remote-app` is given for an application you own), and charters that refer to a defect list. Runs go to `runs-local/`, which git ignores. Budgets and the model can be changed with flags; see the header of [scripts/run-agent.ts](../scripts/run-agent.ts).

## Limits

- The reminder recognizes a described problem by its wording (English words such as "bug", "incorrect", "should be"); it can miss a description, and it can fire on a sentence that is not about a problem. It only asks.
- Cycle detection treats the same kind of step on different items as a repetition; testing one rule on several items in a row can be warned about once, and the model can justify it.
- The model works from accessibility snapshots, not images. Screenshots are captured as evidence for people, but are not sent to the model.
- One tool result shows at most 24,000 characters of page data. Pages that produce longer snapshots are cut, and the cut is marked.
- The quote check compares text, not meaning. It cannot tell whether a statement that quotes correctly is right, it skips quotes it reads as expected or earlier values, and it checks nothing when only screenshots are cited.
- The duplicate check compares cited evidence. Two different problems shown by the same evidence, or by the same error, are refused as one; one problem cited with different evidence is not caught. People still decide duplicates in the review.
- The prompt and budgets are a first version, not tuned on any model.
