# Model providers

The agent talks to models through OpenAI-compatible chat completion endpoints ([src/agent/providers/openai-compatible.ts](../src/agent/providers/openai-compatible.ts)). The first provider is **NVIDIA NIM** (`https://integrate.api.nvidia.com/v1`), using only models the official catalog lists as *Free Endpoint*.

## API key: how it is handled

- The key is read from the environment variable `NVIDIA_API_KEY` at call time, and only sent in the `Authorization` header.
- It is never written to a file, a log, a report, a commit or the console. Every response and error goes through a redaction step before it leaves the client; tests check this with a fake key.
- There is no `.env` file in this repository, and `.env*` is ignored by git.

### Set it for one terminal session only

Typed without echo, gone when the terminal closes.

macOS or Linux (bash or zsh):

```bash
read -rs NVIDIA_API_KEY && export NVIDIA_API_KEY
```

Windows (PowerShell 7):

```powershell
$env:NVIDIA_API_KEY = Read-Host -MaskInput "NVIDIA API key"
```

Windows (PowerShell 5):

```powershell
$s = Read-Host -AsSecureString "NVIDIA API key"
$env:NVIDIA_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
```

For GitHub Actions, store it as a repository secret named `NVIDIA_API_KEY`; never print it in a step.

## Free endpoints only

The models the probes and the agent may use are listed in [src/agent/providers/free-models.ts](../src/agent/providers/free-models.ts): models that appear in `GET /v1/models` and that the official catalog lists as *Free Endpoint*. Anything else is refused in code, so the authorized budget of USD 0 cannot be exceeded by a typo or a default. Free endpoints are a trial service with per-model rate limits that are not published; they are for prototyping and evaluation, not production.

## Probes

The probes answer one question: did this endpoint, in this session, do X? They do not measure how well a model tests software, and their results are not evidence of autonomous defect detection.

Each check ends as `pass`, `fail` or `inconclusive`, with a failure kind when it did not pass:

| Kind | Meaning | Verdict |
|---|---|---|
| `unavailable` | 404, 502, 503, 504: the endpoint was not serving | inconclusive |
| `timeout`, `network` | no answer in time, or no HTTP answer at all | inconclusive |
| `rate_limited`, `auth` | 429 after one wait and retry; 401 or 403 | inconclusive |
| `truncated` | the output limit cut the answer, even after one retry with four times the limit | inconclusive |
| `param_unsupported` | 400 or 422: the endpoint rejects a parameter or an input type (tools, a structured-output mechanism, images) | fail, after trying the alternatives |
| `empty_output` | 200, no text and no tool call, not caused by the limit | fail |
| `wrong_answer` | a complete answer that does not satisfy the check | fail |

Every attempt records `finish_reason` and the token counts the provider reports (prompt, completion, reasoning). Counts it does not report stay empty; nothing is estimated in a report.

### First probe: capabilities (version 2)

```bash
npm run probe:models                                    # every free candidate
npm run probe:models -- --only <model>[,<model>] --repeat 5
```

Six checks per model: basic reply, tool calling, structured output, reasoning, reading text in an image, and recalling a code in about 30k tokens. Version 2 fixes what the review of the first real report found:

- Output limits of 512 to 2,048 tokens, and a retry with four times the limit when the answer is cut, so reasoning models are not counted as unable.
- Structured output tries `response_format` `json_schema`, then `json_object` with the schema in the prompt, then NIM's `guided_json`. A mechanism the endpoint rejects is recorded and the next one runs.
- Reasoning is judged on the answer. Whether a separate trace came back (`reasoning_field`, `think_tags` or `none`) is recorded apart: no trace does not mean no reasoning.
- Long context records the target and the effective prompt tokens.
- Latency comes from `--repeat` samples of the basic check (default 3); fewer than 3 samples are flagged as not a stability measure.

### Second probe: agent readiness

```bash
npm run probe:agentic                                   # the shortlist: Nemotron 3.5 Bolt, Laguna XS 2.1, Nemotron 3 Nano Omni
npm run probe:agentic -- --only <model> --repeat 5
```

It uses the agent loop's real system prompt, tool definitions and tool-result format, with simulated tool results. Values the model must find are random on every run.

| Check | Passes when |
|---|---|
| `multi_turn_tools` | the model navigates, clicks the element reference that only the first tool result contains, and answers with a number that only the second result contains |
| `tool_selection` | in five situations it picks the right next tool: read the page, type in the right field, run the accessibility scan, record a finding citing the right IDs, finish |
| `finding_schema` | a finding from a given list of actions and evidence is valid against the repository's schema and cites only IDs it was given, through `record_finding`; a whole agent output through structured output is recorded as well |
| `vision_unseen` | it reads a reference code, a button label and an error message from two screenshots of a page rendered during the probe |
| `long_context` | it recalls a code in accessibility-snapshot text at about 16k, 32k and 64k tokens (stops at the first miss; effective tokens recorded) |
| `stability` | the typing situation, repeated: success rate, latency, failure kinds |

About 25 requests per model, 2 s apart. Needs Chromium from Playwright for the screenshots (`npx playwright install chromium`).

Both reports go to `probe-results/`, which git ignores, and never contain the key.

## Running the agent

See [agent.md](agent.md).
