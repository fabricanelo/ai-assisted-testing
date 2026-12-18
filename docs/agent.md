# Autonomous agent loop

[src/agent/loop.ts](../src/agent/loop.ts) lets a language model drive an exploration session on its own: it calls browser tools through the harness, reads what comes back, and records findings. Everything after the session is unchanged: the evidence gate and the blind human review judge the findings exactly as they judge a scripted or manual run.

> **Status:** implemented and tested offline with a scripted model, in CI on every push. **It has not yet been run with a real model**, and there are no results about how well any model explores or reports. The model probes described in [providers.md](providers.md) check what an endpoint can do; they are not evidence of defect detection.

## What the model can do

| Tool | What happens |
|---|---|
| The harness's browser tools (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, …) | Executed by the harness. It logs every call, captures evidence after it, and refuses anything off the allowlist or outside the application's origin |
| `accessibility_scan` | The harness's axe-core scan, logged and budgeted like any other action |
| `record_finding` | The finding is validated against the real [agent output schema](../schemas/agent-output.schema.json). If it is invalid, the model gets the errors and can fix it. The loop assigns the finding ID; the model cannot add verdicts or fields of its own |
| `finish_exploration` | Ends the session with notes on coverage and blockers |

Any other tool name the model invents is passed to the harness, which refuses it and logs the attempt. The model has no file system, no script execution in the page and no network outside the application.

The loop checks only the **format** of a finding. Whether its evidence exists, is unchanged and belongs to steps that really ran is the gate's job, after the session. The loop does not filter findings with invented IDs, so the gate can count them: unsupported findings are one of the things the evaluation measures.

## Budgets and stop reasons

The first limit reached ends the session, and the reason is recorded in `stop_reason`:

| Stop reason | Meaning |
|---|---|
| `finished` | the model called `finish_exploration` |
| `turn_budget`, `token_budget`, `time_budget` | model turns, total tokens (prompt plus completion) or wall-clock time ran out |
| `request_budget` | requests to the provider ran out; **retries and failed requests count** |
| `step_budget` | the harness refused an action because its step budget ran out |
| `model_error` | the provider failed after one retry (with its kind: `unavailable`, `timeout`, `rate_limited`…). A provider failure, not a decision of the agent |
| `no_progress` | three turns in a row without a tool call |

Provider failures are also counted by kind in `provider_failures`, including those a retry recovered from, so they are never mixed with the agent's behavior. The output files are written in every case.

When the provider does not report token usage, the token budget still holds: the loop uses an estimate, kept apart from the reported counts (`estimated_for_budget`).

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
| Every budget and stop reason | `runAgent` | `agent-loop.test.ts` |
| Cut tool results are marked and counted | `formatToolResult`, `truncated_tool_results` | `agent-loop.test.ts` |
| Findings validated against the real schema; the model sets no IDs or verdicts | `record_finding` | `agent-loop.test.ts` |
| The prompt sent is the versioned prompt | `systemPrompt` | `agent-loop.test.ts` |
| Pilot builds balanced and in random order | `makeSchedule` | `agent-loop.test.ts` |

## Feasibility pilot

```bash
npm run pilot -- --lab-dir ../qa-practice-lab --charter-file <charter.md> --charter-id PL-01 --pilot pilot-01
npm run pilot -- ... --dry-run    # scripted model, no key: checks the orchestration only
```

Six sessions by default: three on the lab's regular build and three on its build with known defects, in a random order, with the same model, charter, tools, configuration and budgets (50 actions, 60 turns, 120 provider requests, 400,000 tokens, 15 minutes). The agent gets the same URL and charter in every session and is never told the build. Which session ran which build is written only to `schedule.sealed.json`, outside the session folders, to be opened after the blind human review. The agent's original output (`agent-output.json`) is kept as written; the gate only reads it. This is a feasibility pilot, not the evaluation experiment. Its scoring rules were fixed before any real session: [pilot-protocol.md](pilot-protocol.md).

## What a run leaves behind

On top of the harness's files (action log, evidence, sealed manifest):

| File | Content |
|---|---|
| `agent-prompt.json` | Prompt version, the exact system prompt and the tool definitions sent to the model |
| `model-log.jsonl` | One line per model call: latency, finish reason, reported token counts, whether a reasoning trace was returned, the tool calls and the first 1,000 characters of text. Redacted for anything shaped like a key |
| `agent-output.json` | The findings, in the schema the gate expects |
| `agent-summary.json` | Stop reason, turns, provider requests and failures, browser actions, cut results, findings, tokens, time, budgets |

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

- The model works from accessibility snapshots, not images. Screenshots are captured as evidence for people, but are not sent to the model.
- One tool result shows at most 24,000 characters of page data. Pages that produce longer snapshots are cut, and the cut is marked.
- The prompt and budgets are a first version, not tuned on any model.
