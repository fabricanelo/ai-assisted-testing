# Results (measured)

Only what was actually executed and can be re-run from this repository. Goals and the planned experiment live in the [project charter](project-charter.md) and the [evaluation methodology](evaluation-methodology.md).

| What ran | Result | How to reproduce |
|---|---|---|
| Unit tests for the evidence gate and the review rules | 28/28 passed | `npm test` |
| End-to-end run on the demo application (scripted agent, real harness, real Playwright MCP, real gate) | 7 actions, 2 of them refused by the harness (another origin, a tool off the allowlist); both planted defects captured as evidence; of 6 findings, the 2 supported ones passed, the 3 deliberately invalid ones were rejected by the matching check, and 1 false finding with real evidence passed, as the gate is designed to let it (integrity is not validity) | `npm run test:e2e`, `npm run demo` |
| Harness: budget, ordering, failures and manifest | the accessibility scan counts against the step budget; concurrent requests run one at a time, logged in sequence, each with its own evidence; no action is accepted after the run closes; an action that throws is logged as failed, distinct from refused, with no invented evidence, and the queue keeps working; extra metadata cannot overwrite any field the harness owns | `npm run test:e2e` (8 tests) |

Every push runs both in GitHub Actions, and the demo run is kept as a build artifact.

## What these results do not show

- Nothing about how well an AI model explores or reports. In the demo the agent is a fixed script.
- Nothing about performance on real products. The demo application has two planted defects.

## Withheld

The proof of concept was also run against a third-party practice application. Those runs and their results are withheld until its publisher confirms in writing that they can be published.
