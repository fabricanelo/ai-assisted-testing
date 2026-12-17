# Project charter: ai-assisted-testing

## Objective

Show that AI can be built into QA in a way that is **reproducible, measurable and trustworthy**, and show how to measure where it fails. This covers two disciplines: **AI-assisted testing** and **AI testing & evaluation**.

## Initial scope (MVP)

| Capability | Deliverable |
|---|---|
| Scenario generation from requirements | Scenarios for 3 Toolshop user stories (login, register, edit profile), with traceability and human review |
| AI-assisted exploratory testing through MCP | Agent exploring 3 charters (authentication, catalog, checkout) through the Playwright MCP server |
| Automated evidence analysis | Deterministic evidence capture (screenshots, accessibility snapshot, console, network, axe-core) and AI analysis that must cite it |
| Hallucination and false-positive control | Deterministic evidence gate, blind human review, and a regular-build comparison |
| Human validation | Triage template and a recorded verdict for every finding |
| AI testing & evaluation | Metrics report following [evaluation-methodology.md](evaluation-methodology.md) |

## Out of scope (MVP)

- Custom `qa-evidence` MCP server and its contract tests (v2)
- Generating regression tests automatically from confirmed findings (v2)
- Lighthouse performance analysis (v2)
- Comparing models or providers (v2)
- Any code or prompts from commercial or client projects

## Acceptance criteria (targets, not results)

These are the conditions for calling v1 done. Measured results are recorded separately in `docs/results.md` and are never mixed into this list.

- [ ] Agent completes runs end to end on local Toolshop through Playwright MCP, with a full action log
- [ ] Every agent output is validated against `schemas/agent-output.schema.json`, and invalid outputs are counted
- [ ] Gate results and human reviews are stored only in processed findings (`schemas/processed-finding.schema.json`). An agent output that tries to include them is schema-invalid.
- [ ] Gate rejects findings with fabricated or missing evidence. **Tested:** the gate has its own unit tests with crafted invalid findings.
- [ ] Proof of concept passes first (see [results](results.md)). The experiment does not start before it does.
- [ ] 3 charters × 5 runs on with-bugs and 5 runs on the regular build are executed and archived (raw data included)
- [ ] 100% of generated findings, including the ones the gate rejected, are reviewed by a human who cannot see the gate result, with verdict, reason and review time
- [ ] Scenario generation is evaluated for 3 user stories with the metrics defined in the methodology
- [ ] Results report publishes every metric with N, configuration and date, plus the threats to validity. **Publishing is on hold until Testsmith gives written permission.**
- [ ] Manual baseline sessions (`qa-case-studies` case study 07) are completed before the agent runs
- [ ] No API keys in the repository. The run budget is capped and the cost is reported.
- [ ] Fabricio can explain every component in an interview: architecture, the gate logic and how each metric is calculated

## Dependencies

| Dependency | Needed for | Notes |
|---|---|---|
| Local Toolshop: Sprint 5 **and** Sprint 5 with bugs (Docker, or the local setup documented in `docs/local-setup.md`) | Treatment and comparison build | Agent never runs in bulk against the shared hosted instances |
| `@playwright/mcp`, `@playwright/test`, `@axe-core/playwright` | Browser control and evidence | Versions pinned in `package.json` |
| LLM API key and budget | Agent and scenario generation | Spending cap set before the first experiment |
| MCP-capable agent runtime (an agent SDK or a coding-agent CLI) | Connecting model and MCP server | Choice documented in `docs/decisions.md` |
| `qa-case-studies` case study 03 / 07 | Human baseline | Must happen first |
| Review of existing local audit tooling | Avoid rebuilding what exists | **Pending:** requires access to Fabricio's computer. Reuse limited to generic, non-commercial pieces. |

## Risks

| Risk | Mitigation |
|---|---|
| Results look weak (low recall, many incorrect findings) | That is still a valid, valuable result. The portfolio shows the measurement, not a marketing number. |
| API costs grow with 30+ runs | Step and time budgets, a capped key, and cost per run reported |
| Ground-truth bias | Freeze the scope mapping before runs; run the manual baseline first; declare known exposure |
| Toolshop license | Local use only; no redistribution of their code or defect list (by link only) |
