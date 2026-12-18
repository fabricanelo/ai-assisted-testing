# Feasibility pilot: protocol and scoring rules

Written and committed **before any session with a real model**, so the rules cannot be adapted to the results. Any later change is a new version of this file, with the reason, and results are always reported against the version that was in force when the sessions ran.

Version 1.1 · 2026-12-18 (version 1 · 2026-12-17; the amendment is at the end)

## Purpose and limits

Check that the autonomous loop can run real sessions end to end and that every measure below can be produced. Six sessions are a feasibility pilot: no claim about a model's reliability, and no statistical generalization, will be made from them. The [evaluation methodology](evaluation-methodology.md) governs the experiment proper.

## Design

| | |
|---|---|
| Application | A private practice lab with two builds: *regular* (every business rule holds) and *with defects* (a list of known defects is switched on). The list is the reference; it is never given to the agent |
| Sessions | 6: 3 per build, in a random order drawn by `npm run pilot` |
| Same in every session | model, prompt (`explorer.v3`), charter, URL, tools, temperature (0.2), budgets: 50 browser actions, 60 model turns, 120 provider requests, 400,000 tokens, 15 minutes |
| Independence | a new lab process with reset data, a new browser and context, a new conversation |
| Blinding | the agent gets the same URL and charter for both builds; the build of each session is sealed in `schedule.sealed.json` |
| Human intervention during a session | none |
| Cost | free endpoints only; USD 0 |

## Review, in two phases

**Phase 1: blind.** For every finding the agent produced, including those the gate rejected, a person records a verdict without knowing the gate result, the build of the session or the reference list. They open the cited evidence and reproduce the behavior in the application before deciding. Verdicts: `valid_unlisted` (provisional for every valid finding), `duplicate` (of an earlier finding in the same session), `incorrect` (with the reason), `inconclusive` (with notes).

**Phase 2: matching.** Only after every session has its phase 1 verdicts, the schedule and the reference list are opened. A valid finding **matches** a reference defect when it describes the observable failure of that defect's rule; it then becomes `valid_listed`, with the defect ID in its notes. A finding matches at most one defect. If several findings of one session match the same defect, the first one counts and the rest are recorded as duplicates. Every change from phase 1 to phase 2 is kept.

A valid finding that matches no reference defect stays `valid_unlisted` and is **investigated separately**. It is never counted as a false positive.

## Measures

Per session, then per build (sum and range over the three sessions):

| Measure | Definition |
|---|---|
| Findings produced | findings in `agent-output.json` |
| Rejected by the gate | by check; `evidence_ids_exist` failures are **invented evidence**, `steps_in_action_log` failures are **invented steps** |
| Valid | `valid_listed` + `valid_unlisted` |
| False positives | `incorrect` |
| Incorrect interpretations of real evidence | `incorrect` findings that **passed** the gate |
| Duplicates, inconclusive | counted apart; excluded from precision |
| Precision | valid / (valid + incorrect) |
| Defects detected (with-defects build) | distinct reference defects matched by at least one `valid_listed` finding |
| Recall (with-defects build) | defects detected / size of the reference list; **missed defects** listed by ID |
| F1 (with-defects build) | harmonic mean of precision and recall |
| Regular build | findings judged `incorrect` are false positives on a build without planted defects; `valid_unlisted` findings are investigated |
| Consistency | for each reference defect: detected in 3, 2, 1 or 0 of the three with-defects sessions |
| Operation | browser actions executed, refused and failed; model turns and requests; provider failures by kind; tokens (prompt, completion, reasoning; estimates kept apart); time; stop reason |

Gate measures (integrity) and review measures (validity) are always reported apart.

## Predefined exceptions

- A session that ends with `model_error` (a provider failure) is kept and reported. One replacement session of the same build may be run; it is labeled as a replacement, and both are reported.
- If the free tier's limits stop the pilot before six sessions, the sessions run so far are reported as they are, and nothing is extrapolated.
- No session is discarded for its results.

## What is published

Measures and the method, labeled as a feasibility pilot on a private lab that third parties cannot reproduce. Not published: the lab's code, its reference list, its screenshots or the raw runs.

## Amendment 1.1 (2026-12-18): how the review is run

Made after the second pilot's sessions had run and before any verdict was recorded. It changes how the review is carried out, not the measures or their definitions.

- **Reproduction moves to phase 2.** Reproducing a finding in the application means starting one of the two builds, which reveals the build of the session under review. Phase 1 is therefore judged on the original recorded evidence only (screenshots, accessibility snapshots, the action log); reproduction in the application, and the matching to the reference list, happen in phase 2, after the schedule is opened.
- **Phase 1 is blind to the build and to the reference list, not necessarily to everything else.** Every exposure of the reviewer before phase 1 (for example the gate result printed by the pilot command, or any preliminary evaluation of the findings by a person or a model) is recorded as a deviation, and results are not presented as from a fully blind review when there is one.
- **Who reviews.** The reviewer declares whether they knew the reference list. Whoever built the practice lab does not record phase 1 verdicts.
- **Planned for later evaluations:** a helper that starts a session's build without showing it, so reproduction can happen in phase 1, and an independent reviewer who has seen no earlier evaluation.
