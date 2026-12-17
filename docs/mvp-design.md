# MVP design: evidence-first exploratory testing agent

## 1. Purpose

Build the smallest system that can:

1. Generate test scenarios from user stories (**scenario generation from requirements**)
2. Explore a web application autonomously within a charter, through an MCP browser server (**AI-assisted exploratory testing**, **testing through MCP agents**)
3. Turn captured evidence into candidate findings (**automated evidence analysis**)
4. Keep hallucinated or unsupported findings out (**hallucination and incorrect-finding control**)
5. Hand every finding to a person for a final verdict (**human validation**)
6. Produce data for measuring all of the above (**AI testing & evaluation**, see [evaluation-methodology.md](evaluation-methodology.md))

## 2. Components

### [1] Scenario generator

- **Input:** one user story with its acceptance criteria (Toolshop user stories, referenced by link and pinned commit)
- **Output:** a list of test scenarios in Given/When/Then. Each one carries a `traces_to` field pointing to an acceptance criterion, or `"none: proposed beyond requirements"`.
- **Why the traceability field:** a scenario that claims to test a requirement the story does not contain is a *hallucinated requirement*, which can be measured.
- **Human gate:** Fabricio reviews each scenario and marks it `valid`, `invalid`, `duplicate` or `valid: beyond requirements`.

### [2] Exploratory agent

- **Model access:** LLM API with pinned model version, temperature and prompt version. The model is configurable so it can be compared across providers later.
- **Browser control:** [Playwright MCP server](https://github.com/microsoft/playwright-mcp) (`@playwright/mcp`). The agent acts through the MCP tools (navigate, click, type, read the accessibility snapshot) rather than through generated scripts.
- **Charter:** each run gets one charter, a mission plus a scope, for example *"Explore the checkout flow as a logged-in customer to discover defects in address and payment handling."*
- **Guardrails:**
  - Tool allowlist: browser interaction tools only. No arbitrary code execution (`browser_evaluate`, `browser_run_code_unsafe`) and no file access.
  - Host allowlist: the local Toolshop only (navigation and browser network)
  - Step budget (for example 60 tool calls) and time budget (for example 15 min)
  - Test accounts only: Testsmith's published demo accounts
  - No destructive admin actions in v1
- **Output:** an [agent output](../schemas/agent-output.schema.json) document with candidate findings. The harness, not the model, records the action log of every MCP tool call.

### [3] Evidence collector (deterministic, no AI)

This runs alongside the agent in the same browser context and captures facts the agent cannot invent:

| Evidence type | Captured by |
|---|---|
| Screenshot at each step and on every anomaly | Playwright |
| Accessibility snapshot (ARIA tree) | The snapshot Playwright MCP returned to the agent, stored by the harness. A second snapshot taken by the harness would replace the MCP element references (found in the proof of concept). |
| Console errors and warnings | Playwright `page.on('console')` |
| Failed network requests (4xx/5xx, aborted) with request and response metadata | Playwright `page.on('response')` |
| Accessibility violations | `@axe-core/playwright` on each visited page |

Each item gets a stable ID (`EV-<run>-<seq>`) and a SHA-256 hash, and goes into the run's evidence index. The AI receives the evidence index; it does not write it.

### [4] Candidate findings

The model must fill three separate sections for each finding:

- `observed`: factual statements, each citing one or more evidence IDs
- `ai_interpretation`: the model's conclusion (expected vs. actual, suspected cause, proposed severity) with a confidence level
- `reproduction_steps`: steps taken from the action log

### [5] Evidence gate (deterministic)

The gate is code with no AI involved. It wraps each agent finding in a [processed finding](../schemas/processed-finding.schema.json) and records these checks:

| Check | Fails when |
|---|---|
| `schema_valid` | The agent output does not validate against `agent-output.schema.json`. This includes any attempt by the model to write fields it does not own, such as a gate result or a verdict. |
| `has_evidence` | An `observed` statement cites no evidence |
| `evidence_ids_exist` | A cited evidence ID is not in the run's evidence index (**fabricated evidence**) |
| `run_identity` | The output's `run_id` or `charter_id` does not match the run manifest (well-formed IDs of another run or charter are rejected too) |
| `evidence_integrity` | A cited evidence file is missing, points outside the run directory, or its SHA-256 no longer matches the hash recorded at capture |
| `run_artifacts_intact` | The evidence index or the action log changed after the harness closed the run (their SHA-256 hashes are stored in the run manifest) |

**What passing means.** The checks prove integrity: the evidence exists, it is unchanged, and the steps ran. They do not prove validity: whether the evidence supports the statement is judged in the human review, which opens the evidence.

**Trust model.** The hashes are compared against values the harness recorded when the run closed (evidence index and run manifest). They detect later edits as long as the manifest is intact; they are not an independent signature. Someone with write access to the run directory could rewrite evidence, index and manifest consistently. Keeping the manifest hash outside the run directory (CI artifact, commit, signature) closes that gap; the agent never has write access to the run directory, only to the harness's HTTP API.

**Execution order.** The harness runs one action at a time, in arrival order, even when requests arrive concurrently, so the action log is in sequence and every evidence item belongs to the action that produced it. Every action, the accessibility scan included, goes through the same refusal rules: step budget, tool allowlist, allowed origin.
| `steps_in_action_log` | A reproduction step references an action that is not in the harness's action log, was refused, or **failed** (**fabricated steps**) |

A finding passes only if all checks pass. Rejected findings are kept and counted. Rejections are part of the evaluation, not something to hide.

**What the gate does not prove.** A finding that passes the gate cites evidence that exists, is unchanged, and was produced by actions that really happened. That does **not** mean the evidence supports the conclusion. A screenshot can be real and still not show what the finding claims, and a real console error can have nothing to do with the behavior described. Only the human review judges whether the evidence supports the claim. The gate removes fabricated support; it does not confirm real support.

**Ownership of fields.** The model writes only the agent output. The gate writes `gate`. The human writes `human_review`. Because the model's schema has no place for those fields, it cannot mark its own findings as validated or confirmed.

### [6] Human review

A person reviews **every** generated finding, including the ones the gate rejected, so precision can be measured before and after the gate. The gate result is hidden during review. The reviewer records:

| Verdict | Meaning |
|---|---|
| `valid_listed` | Real defect, reproduced by the reviewer, and it matches one or more of Testsmith's known defects |
| `valid_unlisted` | Real defect, reproduced by the reviewer, not on the known list |
| `duplicate` | Same defect as another finding in the same run. `duplicate_of` is required. |
| `incorrect` | Not a defect. A reason is required: `misread_evidence`, `expected_behavior`, `unsupported_inference`, `environment_issue` or `not_reproducible`. |
| `inconclusive` | Cannot be decided with the available information. A note is required. |

The reviewer also records the severity they would assign and the review time in minutes.

### [7] Report

One report per run, with the three layers in separate columns (**Observed · AI conclusion · Human verdict**) and links to the evidence. The evaluation script aggregates reports across runs.

## 3. Where MCP is demonstrated

| Phase | MCP use |
|---|---|
| MVP | The agent drives the browser **only** through the Playwright MCP server. The run log records every MCP tool call. |
| v2 | A small custom MCP server, `qa-evidence`, exposes tools such as `get_console_errors`, `get_failed_requests`, `run_axe_scan` and `submit_finding`. `submit_finding` runs the gate server-side, so the agent gets immediate feedback when it cites evidence that does not exist. |
| v2 | Testing the MCP server itself: contract tests for its tools (inputs, outputs, error handling) — this is *testing AI infrastructure*, part of AI testing & evaluation |

## 4. Out of scope for the MVP

- Self-healing locators and automatic test maintenance
- Converting findings into Playwright regression tests automatically (v2: a proposed test for each **confirmed** finding, reviewed by a human)
- Cross-browser runs
- Security probing by the agent (kept in `api-testing-framework` with deterministic tests)

## 5. Independence from prior work

This is a new implementation. It does not copy or derive code from any commercial or client project. Design ideas carried over from earlier audit tooling are limited to general, well-known techniques: Playwright, axe-core, and Lighthouse in a later phase.
