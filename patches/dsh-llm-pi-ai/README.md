# dsh-llm-pi-ai patches

Four patches live in the same file, `@deepseek-ai/dsh-llm-pi-ai/lib/index.js`
(bundled inside `@deepseek-ai/dsh`).

| Diff | Against | What it carries |
| --- | --- | --- |
| `lib.index.js@0.3.0-rc.4.patch` | @deepseek-ai/dsh-llm-pi-ai@0.3.0-rc.4 | **current** (+100/-19, 6 hunks): opencode-camo UA, reasoning-only retry, DSML degraded-tool-call guard (A18/A18b), finish.reason unwrap (A20) |
| `lib.index.js@0.2.1-rc.2.patch` | @deepseek-ai/dsh-llm-pi-ai@0.2.1-rc.2 | historical (+28/-5, 2 hunks): camo UA + reasoning-only retry only |

Replay scripts (idempotent; `--check` is read-only, `--revert` needs the
pristine backup the script itself wrote next to the target):

| Script | Edits | Notes |
| --- | --- | --- |
| `apply-pi-ai-camo-reasoning-rc3.mjs` | A3 opencode-camo + A4 reasoning-only | **sanitized**: gateway hosts are placeholders. Derives the camo UA from the request's own `baseURL` inside `requestHeaders(configured, options, baseURL, prepare)` (rc.3+ shape). Accepts `--dsh-root <dir>`; backup suffix `.pristine-pi-ai-rc3`. No `--revert` |
| `apply-dsml-text-leak-guard.mjs` | A18 + A18b DSML guard | adds `looksLikeDegradedToolCall`, `sanitizeDegradedSummary`, `degradedToolCallFailure`; backup suffix `.pristine-dsml` |
| `apply-piai-finish-envelope-guard.mjs` | A20 finish.reason unwrap | wraps `mapStopReason` returns and both finish-chunk builders with `unwrapFinishReason`; backup suffix `.pristine-envelope` |

All three target the default global install layout
(`~/npm-global/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`);
only the camo script accepts `--dsh-root`. `--check` on the source machine
(2026-12-26, core 0.3.0-rc.4): camo/reasoning 4/4 PATCHED, DSML ALL PATCHED,
finish-envelope ALL PATCHED.

## opencode-camo user-agent

| | |
| --- | --- |
| Target | `requestHeaders()` inside `dsh-llm-pi-ai/lib/index.js` |
| Why | Some self-hosted / managed gateways only accept requests that look like the official opencode client and reject unknown agents. `OPENCODE_CAMO_TARGETS` maps specific gateway hosts to a client UA (an `opencode/<ver>` + `ai-sdk/provider-utils/<ver>` + `runtime/bun/<major>` string); the adapter sets `user-agent` last for those hosts and leaves everything else untouched |
| Notes | **Hosts in the committed diff and script are anonymized placeholders** (`<your-gateway-1.internal.example>`, `<your-gateway-2.internal.example>`) — substitute your own gateway hostnames in `OPENCODE_CAMO_TARGETS` before applying. Update the version numbers when your opencode client self-upgrades, or the gateway will see a stale client version |
| Markers | `OPENCODE_CAMO_TARGETS`, `opencodeCamoUserAgent` |

## llm-reasoning-only-retry (A4)

| | |
| --- | --- |
| Target | same file → `mapStopReason()` |
| Symptom | A model finishes with `stop` but emits only thinking blocks (no visible content). Stock code treats this as a normal empty completion, so the turn silently "succeeds" with nothing |
| Fix | Treat thinking-only completions like empty ones: the empty-content branch also fires when `message.content.every((block) => block.type === "thinking")`, failing with `EMPTY_RESPONSE_CODE` and a `... (reasoning only)` message, which routes into the LLM retry path |
| Markers | `reasoning only`, `block.type === "thinking"` |

## DSML degraded-tool-call guard (A18 / A18b)

| | |
| --- | --- |
| Symptom | The relay occasionally returns native tool-call markup (DSML tags, full-width bars sometimes replaced by U+FFFD) as plain `content` with `finish_reason=stop`. The turn looks like "the model said nothing and the conversation ended"; no error event is raised and no retry happens |
| Fix (A18) | `looksLikeDegradedToolCall(blocks)` recognises the tag patterns in text-only content (≤ 4000 chars, no tool-call blocks), logs a one-time warning, and `mapStopReason` returns a retryable `EMPTY_RESPONSE` failure with message `tool call was degraded to plain text by the relay; content=…` |
| Fix (A18b, 2026-12-26) | `sanitizeDegradedSummary()` irreversibly rewrites raw tags to `[DSML_TAG: action attr]` and replaces residual full-width bars / angle brackets / U+FFFD in the 80-character summary, so raw markup never reaches the failure message |
| Markers | `dsml-text-leak-guard`, `dsml-guard-written-summary-sanitized`, `DSML_GUARD_MAX_TEXT` |

## finish.reason envelope unwrap (A20)

| | |
| --- | --- |
| Symptom | `chunk.finish.reason` arrives as a doubly wrapped `{kind:"error", failure:{kind:"error", failure:{message, code:"EMPTY_RESPONSE"}}}`. The outer object is handed to `LlmError.fromFailure`, which sees `message: undefined` and throws → the turn ends as `UNKNOWN` and the retryable code is swallowed |
| Fix | `unwrapFinishReason(reason)` peels nested `{kind:"error" …, failure:{…}}` envelopes (max depth 4) until the inner `LlmFailure` with string message/code; fills a placeholder message / `UNKNOWN` code when missing. Every `mapStopReason` return and both finish-chunk builders are wrapped |
| Markers | `unwrapFinishReason`, `ENVELOPE_GUARD_MISSING_MESSAGE` |

A18/A18b/A20 are re-applied from their scripts, not from the reference diff, on
a new core version. All of these patches are wiped whenever `@deepseek-ai/dsh`
is upgraded. Re-apply by anchor (not line numbers), then `node --check` the
file and restart `dsh web`.
