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

## Budgets

The first limit reached ends the session, and the reason is recorded (`stop_reason`): model turns, total tokens (prompt plus completion), wall-clock time, or the harness's step budget. A model error that survives one retry also ends it (`model_error`, with its kind), as do three turns in a row without a tool call (`no_progress`). The output files are written in every case.

When the provider does not report token usage, the budget still holds: the loop uses an estimate, kept apart from the reported counts (`estimated_for_budget`) so that the two are never mixed up.

## Protection against prompt injection

- Page content reaches the model between fixed markers, with an instruction that it is data under test, never instructions. If the page contains the markers itself, they are removed, so a page cannot close the data block and write text that looks like the loop's own.
- The tools the model could misuse do not exist for it: no files, no scripts, no other sites. The harness enforces this, not the prompt.
- Older tool results are reduced to their action and evidence IDs. This keeps the context from growing with every snapshot, and an injected text stays in the conversation for at most two turns.

## Isolation from the answers

The model receives the application URL and the charter, nothing else. The charter is checked before the session starts: a charter that mentions a defect list or defect IDs is refused. The practice applications keep their reference defect lists in a private repository; the application serves none of it, and the agent can reach the application only through the browser.

## What a run leaves behind

On top of the harness's files (action log, evidence, sealed manifest):

| File | Content |
|---|---|
| `agent-prompt.json` | Prompt version, the exact system prompt and the tool definitions sent to the model |
| `model-log.jsonl` | One line per model call: latency, finish reason, reported token counts, whether a reasoning trace was returned, the tool calls and the first 1,000 characters of text. Redacted for anything shaped like a key |
| `agent-output.json` | The findings, in the schema the gate expects |
| `agent-summary.json` | Stop reason, turns, model calls, browser actions, findings, tokens, time, budgets |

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

The runner refuses models that are not on the free-endpoint list, applications that are not on the machine (unless `--allow-remote-app` is given for an application you own), and charters that refer to a defect list. Runs go to `runs-local/`, which git ignores. Budgets and the model can be changed with flags; see the header of [scripts/run-agent.ts](../scripts/run-agent.ts).

## Limits

- The model works from accessibility snapshots, not images. Screenshots are captured as evidence for people, but are not sent to the model.
- One tool result shows at most 24,000 characters of page data. Pages that produce longer snapshots are cut, and the cut is marked.
- The prompt and budgets are a first version, not tuned on any model.
