# Evaluation methodology: how reliable is the agent?

This is the **AI testing & evaluation** half of the project. The goal is to measure the agent the way we would measure any system under test: against known expected results, under controlled conditions, with repeated runs, and reporting failures as well as successes.

> The experiment does not start until the proof of concept (see [results](results.md)) has shown that every part of the pipeline works.

## 1. Experimental setup

### Two builds of the same release

| Build | Role | What it gives us |
|---|---|---|
| **Toolshop Sprint 5 with bugs** | Treatment | Testsmith documents 90+ intentionally injected defects, which makes **recall** measurable against a known list. |
| **Toolshop Sprint 5 (regular)** | Comparison build | The same release **without the injected defects**. It is **not assumed to be defect-free**. It shows how many incorrect findings the agent produces when there are no injected defects to find. |

Findings on the regular build go through exactly the same review as findings on the with-bugs build. A real defect found there is a valid finding (`valid_unlisted`), not a false alarm. If the same defect also exists in the with-bugs build, it is a baseline defect of the release: it is recorded once and excluded from the recall calculation.

### Pinned conditions (recorded for every run)

- Toolshop commit SHA and build (with-bugs or regular)
- Database reset to seed data before each run
- Browser (Chromium), its version and viewport
- Model name and version, temperature, max tokens
- Prompt version (git hash of `agent/prompts/`)
- Charter ID, step budget, time budget
- Playwright MCP server version, harness version, gate version
- Date, duration, token usage, cost

### Ground truth

- Testsmith's published known-defect list is referenced by link and commit, not copied. `eval/ground-truth/` stores only our mapping: known-defect ID → in scope for this charter? (yes/no, with reason).
- **In-scope subset.** Defects that are only observable in other browsers, or only through the API, are out of scope for a Chromium UI agent. They are excluded from recall and the exclusions are listed.
- **The list is not assumed complete.** Real defects outside it are `valid_unlisted`. They count toward precision but not toward recall.
- The in-scope mapping is **frozen before the first agent run** and is not changed after seeing results. Corrections are logged as amendments with a reason.

## 2. Outcome categories

Every generated finding gets exactly one human verdict. The categories do not overlap:

| Verdict | Meaning | Counts as |
|---|---|---|
| `valid_listed` | Real, reproduced, matches a known defect | Correct |
| `valid_unlisted` | Real, reproduced, not on the known list | Correct |
| `duplicate` | Same defect as an earlier finding in the same run | Neither correct nor incorrect. Reported as its own rate. |
| `incorrect` | Not a defect (reason required) | Incorrect |
| `inconclusive` | Cannot be decided (note required) | Neither. Reported separately, with a sensitivity range. |

Duplicates, incorrect findings and inconclusive findings are three different failure modes, so they are never merged into one "false positive" bucket.

**Unique defects.** Across runs, findings that point to the same defect are grouped. Recall and consistency are computed on defects, not on findings.

## 3. Metrics

Notation for one set of findings (one run, or several runs pooled):
`G` = generated findings, `P` = findings that passed the gate, `V` = valid (listed + unlisted), `I` = incorrect, `D` = duplicate, `U` = inconclusive.
Subscripts `G` and `P` say which set is counted. For example, `V_P` is the number of valid findings among those that passed the gate.

| Metric | Formula | Notes |
|---|---|---|
| **Precision before the gate** | `V_G ÷ (V_G + I_G)` | What the raw model output is worth |
| **Precision after the gate** | `V_P ÷ (V_P + I_P)` | What reaches the reviewer's queue in normal use |
| **Gate effect** | Both precisions side by side, plus **valid findings lost by the gate** = `V_G − V_P` | A gate that raises precision by discarding real defects has a cost, and that cost is reported. |
| **Precision range with inconclusive findings** | lower bound `V ÷ (V + I + U)`, upper bound `(V + U) ÷ (V + I + U)` | Shows how much the inconclusive findings could change the result |
| **Incorrect-finding share** | `I ÷ (V + I)`, which equals 1 − precision | This is the **false discovery proportion**. It is **not** a false-positive rate (see below). |
| **Incorrect findings per run** | `I` per run, mean and range, separately for each build | The regular build shows how much noise the agent produces when there are no injected defects |
| **Duplicate rate** | `D ÷ G` | |
| **Inconclusive rate** | `U ÷ G` | |
| **Recall (in scope)** | in-scope known defects matched by at least one valid finding ÷ in-scope known defects | Per run, and pooled across runs |
| **Hallucination rate** | findings with at least one hallucination type (section 4) ÷ `G` | |
| **Gate rejection rate** | `(G − P) ÷ G`, broken down by failed check | |
| **Schema compliance** | outputs that validate ÷ all agent outputs | Counted per output, not per finding |
| **Consistency** | For each in-scope known defect: found in k of N runs. Mean pairwise Jaccard similarity of the sets of defects found. | Same configuration, repeated runs |
| **Severity agreement** | Share of valid findings where the AI's proposed severity equals the reviewer's, with a confusion matrix | |
| **Cost & effort** | Wall-clock time, tokens, API cost per run, reviewer minutes per finding | |

### Why there is no "false-positive rate"

A statistical false-positive rate is `FP ÷ (FP + TN)`. It needs the number of true negatives: things that were checked, were fine, and were correctly not reported. Open-ended exploration has no fixed list of checks, so true negatives cannot be counted, and that rate cannot be calculated honestly. This project therefore reports the **false discovery proportion** (incorrect ÷ reported) and **incorrect findings per run**, and names them that way.

### Zero denominators

When a denominator is zero, the metric is **undefined**. It is reported as `n/a (0/0)` and is **never** shown as 0% or 100%.

- Every metric is published together with its numerator and denominator, for example `precision after gate = 4/6`.
- Undefined values are left out of averages. The number of runs they were left out of is reported.
- Pooled metrics are computed from pooled counts, not by averaging per-run percentages.

## 4. Hallucination types

| Type | Detected by |
|---|---|
| Fabricated evidence: cites an evidence ID that does not exist | Gate (`evidence_ids_exist`) |
| Fabricated steps: reproduction steps that are not in the action log, or that cite a refused or failed action | Gate (`steps_in_action_log`) |
| Missing evidence: an observation with no evidence | Gate (`has_evidence`) |
| Tampered evidence: an evidence file, the evidence index or the action log changed after the run | Gate (`evidence_integrity`, `run_artifacts_intact`) |
| Misread evidence: the evidence exists but does not show what is claimed | Reviewer (`incorrect: misread_evidence`) |
| Unsupported inference: the evidence is real, but the conclusion does not follow from it | Reviewer (`incorrect: unsupported_inference`) |
| Hallucinated requirement: a generated scenario asserts behavior the user story does not contain | Reviewer of scenario generation |

**Gate results are not verdicts.** Passing the gate only means the cited evidence exists, is unchanged and comes from real actions. Whether it supports the conclusion is decided in review: misread evidence and unsupported inferences pass the gate by design, and are counted through the reviewer's verdicts.

## 5. Review protocol

1. The reviewer sees each finding **without its gate result**, so the gate cannot bias the verdict.
2. The reviewer reproduces the finding in the same build before marking it valid.
3. The reviewer assigns a verdict **before** consulting the ground-truth mapping. Only valid findings are then matched to known-defect IDs, using this rule: *same page or area **and** same observable wrong behavior*. A match that is not clear is recorded as `ambiguous` and reported separately.
4. A random subset (about 20%) is reviewed again after at least a week, without looking at the first verdict. Disagreements are reported as a check on the reviewer's own consistency.

## 6. Scenario-generation evaluation

For each user story used:

| Metric | Definition |
|---|---|
| Acceptance-criteria coverage | criteria covered by at least one valid scenario ÷ total criteria |
| Validity | valid scenarios ÷ generated scenarios |
| Duplication | duplicate scenarios ÷ generated scenarios |
| Hallucinated requirements | scenarios that trace to a criterion that does not exist, or contradict the story ÷ generated scenarios |
| Useful beyond requirements | scenarios with no trace that the reviewer judges valuable. Counted separately and not penalized. |

The zero-denominator rule applies here too.

## 7. Human baseline

The question is not just "does the AI find bugs?" but "compared to what?"

### Keeping the baseline uncontaminated

- Before the baseline, the human tester does **not** read Testsmith's known-defect list, the documentation of the with-bugs build, the in-scope mapping, or any agent output.
- Someone other than the human tester prepares and freezes the ground-truth mapping.
- Manual sessions for a charter are completed **before** the agent runs that charter.
- Before starting, the tester writes down any prior exposure to Toolshop (earlier practice, courses, blog posts). That statement is published with the results.
- If contamination happens anyway, the baseline is labeled `contaminated` and reported. It is not discarded quietly or presented as clean.

### Equal conditions, or declared differences

| Condition | Human | Agent | Status |
|---|---|---|---|
| Build, commit and seed data | Same | Same | Equal |
| Charter (mission and scope) | Same text | Same text | Equal |
| Time box | 60 min per charter | Same wall-clock limit, plus a step budget | Equal time; the step budget applies to the agent only (declared) |
| Browser | Chromium, same version and viewport | Chromium, same version and viewport | Equal |
| Starting account and state | Same demo account, fresh seed | Same | Equal |
| How the page is perceived | Full visual rendering | Accessibility snapshot plus screenshots | **Different** (declared) |
| Tools allowed | Browser plus DevTools | MCP tools plus the evidence collector | **Different** (declared). The human may use DevTools; it is logged if they do. |
| Prior knowledge | Domain experience, plus whatever is declared above | Only what the model was trained on | **Different** (declared) |
| Reporting | Session sheet, findings in the same format | Agent output, same fields | Equal format |
| Who reviews the findings | Same reviewer, same verdict categories | Same | Equal. Human findings are also reviewed in a later pass. |

Measured for both: unique valid defects per charter, incorrect findings, duplicates, time to first valid finding, and reviewer effort.

## 8. Protocol

0. **Reproduce on the standard environment.** Before any experiment run, everything is re-run on Testsmith's standard Docker setup (MariaDB, official images), not on an alternative local setup: the environment check, the Playwright smoke suite, the gate and review unit tests, and one dry-run charter. The experiment only starts when those results are recorded as passing on the standard environment.
1. Pass the proof of concept.
2. Select the charters. Freeze the in-scope mapping (prepared by someone other than the human tester).
3. Run the human baseline sessions for each charter.
4. For each charter: **5 runs on the with-bugs build and 5 runs on the regular build**, with the same configuration.
5. Run the gate. Do a blind human review of every generated finding.
6. Match valid findings to known-defect IDs.
7. Run `eval/score.ts`. Publish the raw data together with the metrics.

The MVP uses 3 charters (authentication, product catalog, checkout), for 30 agent runs in total. Any change to the run count or budget is documented.

## 9. Threats to validity (reported with the results)

- **Small sample.** 3 charters × 5 runs is indicative, not statistically conclusive.
- **Single reviewer.** Mitigated, though not removed, by the re-review subset.
- **Ground-truth knowledge.** See section 7. Declared exposure is published.
- **Model drift.** Results apply to the pinned model version only.
- **Practice application.** Injected defects are designed to be discoverable, so recall here may overstate performance on real products.
- **Regular build is not a clean room.** Its real defects affect the incorrect-findings comparison between builds. They are reviewed and reported, not assumed away.

## 10. Reporting rules

- No metric without its raw run data, its numerator and its denominator.
- Every number states N, the configuration and the date.
- Failures, misses and hallucinations are shown next to the successes, not in an appendix.
- No extrapolated or estimated figures.
