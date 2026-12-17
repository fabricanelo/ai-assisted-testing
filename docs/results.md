# Results (measured)

Only what was actually executed and can be re-run from this repository. Goals and the planned experiment live in the [project charter](project-charter.md) and the [evaluation methodology](evaluation-methodology.md).

| What ran | Result | How to reproduce |
|---|---|---|
| Unit tests: evidence gate and review rules (29), provider client and key handling (4), capability probe (11), agent-readiness probe (7), agent loop, NIM adapter and pilot schedule (18), all offline with fake endpoints | 69/69 passed | `npm test` |
| End-to-end run on the demo application (scripted agent, real harness, real Playwright MCP, real gate) | 7 actions, 2 of them refused by the harness (another origin, a tool off the allowlist); both planted defects captured as evidence; of 6 findings, the 2 supported ones passed, the 3 deliberately invalid ones were rejected by the matching check, and 1 false finding with real evidence passed, as the gate is designed to let it (integrity is not validity) | `npm run test:e2e`, `npm run demo` |
| Agent loop with a scripted model on the demo application (real harness, Playwright MCP, gate) | 8 model turns, 5 browser actions, session ended by the model; 2 findings recorded, both passed the gate. Leaving the application and calling a tool off the allowlist are refused and logged. A hostile page's text stays inside the data fence, only allowed tools are offered, and the key reaches no run file. The vision probe renders a new random page each time | `npm run test:e2e` (4 tests), `npm run demo:agent` |
| Network isolation of the browser | an image, a script's `fetch`, a link, a form post and a redirect to another origin: the outside server received no request; a redirect inside the application still works | `npm run test:e2e` (1 test) |
| Harness: budget, ordering, failures and manifest | the accessibility scan counts against the step budget; concurrent requests run one at a time, logged in sequence, each with its own evidence; no action is accepted after the run closes; an action that throws is logged as failed, distinct from refused, with no invented evidence, and the queue keeps working; extra metadata cannot overwrite any field the harness owns | `npm run test:e2e` (session and demo tests) |

Every push runs both in GitHub Actions, and the demo run is kept as a build artifact.

## What these results do not show

- Nothing about how well an AI model explores or reports. In both demos the agent is a fixed script; the loop has not run with a real model.
- Nothing from the model probes: they check endpoint capabilities and are not evidence of defect detection. Their reports are not published here.
- Nothing about performance on real products. The demo application has two planted defects.

## Withheld

The proof of concept was also run against a third-party practice application. Those runs and their results are withheld until its publisher confirms in writing that they can be published.
