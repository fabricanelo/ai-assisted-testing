# ai-assisted-testing

Using AI to test software, and testing the AI that does it.

> **Status: proof of concept.** The harness, deterministic evidence capture, evidence gate and blind human-review tooling are implemented and tested, and the whole pipeline runs end to end on a demo application included here. The autonomous agent loop (version 0.2) is implemented and tested **offline, with scripted models**; there are **no published results** of it with a real language model. The evaluation experiment has not run. There are no reliability results.

## The idea

An AI agent explores a web application through a browser it controls with **Playwright MCP**. The agent may report findings, but it cannot create evidence: a harness with no AI in it records every action and captures the evidence after each one. A deterministic **evidence gate** rejects any finding whose evidence is missing, invented, altered, or tied to a step that never happened. A person reviews every finding **blind** to the gate result and decides.

| Layer | Who writes it |
|---|---|
| What was observed (screenshots, accessibility snapshots, console, network, axe-core) | The harness |
| What the AI concluded | The agent, labeled as interpretation |
| Whether the evidence is real and unchanged | The gate, deterministically |
| Whether it is a defect | A person |

## How it works

```
 Exploration charter
        │
        ▼
 [1] Agent  ◄──►  [2] Harness  ◄──►  Playwright MCP server  ◄──►  application under test
                      │  tool allowlist, one allowed origin, step budget
                      │  action log (written by the harness, not the agent)
                      ▼
                 [3] Evidence collector (deterministic): screenshot, accessibility snapshot,
                      console errors, HTTP errors, failed requests, axe-core, each with SHA-256
                      │
 [4] Candidate findings (agent output, schema-limited) cite evidence and action IDs
                      │
                 [5] Evidence gate (no AI): schema, same run and charter as the manifest,
                      evidence present, evidence exists, evidence unchanged, run artifacts unchanged,
                      steps actually executed
                      │
                 [6] Blind human review ──► valid / duplicate / incorrect / inconclusive
```

Details: [MVP design](docs/mvp-design.md) · [Agent loop](docs/agent.md) · [Model providers and probes](docs/providers.md) · [Evaluation methodology](docs/evaluation-methodology.md) · [Project charter](docs/project-charter.md) · [Agent output schema](schemas/agent-output.schema.json) · [Processed finding schema](schemas/processed-finding.schema.json)

## Try it

Requirements: Node.js 20 or newer. Everything below runs with this repository alone: no API keys, no AI model, no external application.

```bash
npm ci
npx playwright install chromium
npm test            # unit tests: every gate check and review rule
npm run test:e2e    # end to end on the demo application
npm run demo        # the same run, kept in demo-runs/demo-001/
npm run demo:agent  # the autonomous loop with a scripted model, kept in demo-runs/agent-demo-001/
```

`npm run demo` starts the [demo application](demo/DEFECTS.md) (one page with two planted defects), drives it through the real harness and Playwright MCP, writes an agent output, runs the gate and builds the blind review sheet. Open `demo-runs/demo-001/`:

| File | What it is |
|---|---|
| `action-log.jsonl` | Every action, including the two the harness refused |
| `evidence-index.json`, `evidence/` | The captured evidence, with SHA-256 hashes |
| `run-manifest.json` | Versions, budget and the integrity hashes sealed when the run closed |
| `agent-output.json` | 6 findings: 2 supported, 3 the gate must reject, 1 that passes the gate although it is false |
| `gate-report.json`, `processed/` | The gate's decision for every finding, check by check |
| `review/review-sheet.md` | The blind review sheet a person fills in |

The agent in the demo is a **fixed script**, not a language model. It exists to show that the pipeline works and that the gate rejects what it must. It says nothing about how well an AI explores or reports.

`npm run demo:agent` runs the [autonomous loop](docs/agent.md) on the same application, with a scripted policy in place of the model: it sees only what a model would see (the system prompt and the tool results) and answers with tool calls. Its two findings go through the same gate and review sheet. This checks the loop's plumbing (tools, budgets, model log, finding validation, protection of page data), not any model's judgment.

### Running a session with your own agent

```bash
# 1. start a run: the harness owns the browser, the action log and the evidence
npm run session -- --run my-run --charter MY-01 --app http://localhost:4300 --budget 20

# 2. the agent drives it through http://127.0.0.1:7300
#    GET /tools · POST /call {tool, args} · POST /axe · GET /evidence · POST /finish {manifest_extra}
#    and writes runs/my-run/agent-output.json

# 3. deterministic gate, then blind human review
npm run gate -- runs/my-run
npm run review -- sheet runs/my-run
npm run review -- apply runs/my-run runs/my-run/review/reviews.json
```

Every action gets exactly one entry in the action log, with a status: `executed`, `refused` (blocked by the harness's rules: step budget, tool allowlist, allowed origin) or `failed` (the harness hit an exception; the entry records where and why, and keeps only the evidence that was really captured). Actions run one at a time, in arrival order. `manifest_extra` accepts only a fixed set of descriptive fields (agent, model, model version, prompt version, temperature, demo, app, notes), stored under `extra`; it cannot change anything the harness records.

The agent prompt is versioned in [agent/prompts](agent/prompts). The agent receives page content as data and is told never to follow instructions found in it.

## What the gate guarantees, and what it does not

**Integrity, not validity.** A finding that passes the gate belongs to this run and charter, cites evidence that exists, was captured by the harness, and has not changed since the run closed, and its steps really ran. It does **not** mean the evidence supports the statement or that the finding is a defect. The demo includes a finding that passes the gate although its statement is false; only the human review, which opens the evidence, can catch it.

**Trust model of the hashes.** When a run closes, the harness writes the SHA-256 of every evidence file into the evidence index, and the hashes of the evidence index and the action log into the run manifest. The gate recomputes them all. This detects any change made **after** the run to the evidence, the index or the log, as long as the manifest is intact. It is **not** an independent signature: anyone who can write to the run directory can replace the evidence and rewrite the index and the manifest consistently, and the gate would not notice. To make a run tamper-evident against that, its manifest hash must be kept somewhere the agent and the run directory cannot reach (a CI artifact, a commit, a signature). The agent itself has no write access to evidence: it only reaches the harness's HTTP API.

## Systems under test

The harness works against any web application: pass its address with `--app` (and an API origin with `--api`, if the browser needs to reach one).

| Where runs come from | Who can reproduce them |
|---|---|
| The demo application in `demo/` | Anyone, with this repository alone (`npm run demo`) |
| An application you run yourself | You, with `npm run session -- --app <your url>` |
| My private practice lab (a separate application with synthetic data and known defects, kept private so evaluated agents never see its defect list) | Only with access to that lab. No runs against it are published yet; when they are, they will be labeled as such |

## Results

Measured results, kept apart from goals: [docs/results.md](docs/results.md). In short: the unit tests and the end-to-end demo pass, in CI on every push.

## Limitations

- **No results of the autonomous loop with a real model are published.** First feasibility sessions with a free model are under review against a private lab; until then the loop is shown working with scripted models only. The model probes check what free endpoints can do (tool calling, structured output, images, context); they say nothing about defect detection.
- **No reliability numbers.** Precision, recall, hallucination rate and consistency need the [evaluation experiment](docs/evaluation-methodology.md), which has not run.
- **The gate checks that evidence is real, not that it supports the conclusion.** A misread screenshot passes the gate by design; the human review is there for that.
- **The hashes are integrity checks against the manifest, not signatures.** See the trust model above.
- **The demo application is tiny.** It proves the plumbing, not usefulness on real products.
- **Results on the practice application used for the proof of concept are withheld** until its publisher confirms they can be published. This repository contains none of that application's code.

## Structure

```
src/harness/       MCP client and Playwright MCP server sharing one browser context; allowlist; action log; evidence collector
src/gate/          the evidence gate
src/triage/        blind review sheet and schema-validated verdicts
src/shared/        run file layout, schema loading
src/agent/         autonomous loop, model interface, scripted model, NVIDIA NIM adapter (free endpoints only)
src/probe/         shared logic of the model probes: variants, failure kinds, latency
scripts/           command-line entry points: session, gate, review, env-check, probes, agent
demo/              demo application with planted defects, the scripted end-to-end run, and the loop's scripted demo
agent/             versioned prompts and exploration charters
schemas/           what the model may write, and what only the pipeline writes
tests/             unit tests and the end-to-end test
docs/              design, evaluation method, charter, results
```

## How this was built

I set the requirements, the architecture and the acceptance criteria, and I review and test every change. The code was written by AI coding agents under that direction.

## License

[MIT](LICENSE). Dependencies keep their own licenses (MIT, ISC, Apache-2.0, BSD, and MPL-2.0 for axe-core, used unmodified).
