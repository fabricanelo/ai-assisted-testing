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

## Capability probe

```bash
npm run probe:models
```

Six small requests per candidate model: a basic reply, tool calling, structured output (OpenAI `json_schema`, then NIM `guided_json`), a separate reasoning trace, reading text from an image, and recalling a code hidden in about 30k tokens of context. Requests are spaced to stay under the free tier's rate limit. A model that does not answer the first request is skipped. The report goes to `probe-results/`, which is ignored by git, and holds statuses, latencies, token counts and short redacted excerpts, never the key.

Free endpoints are a trial service with per-model rate limits; they are for prototyping and evaluation, not production.
