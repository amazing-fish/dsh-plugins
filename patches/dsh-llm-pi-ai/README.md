# dsh-llm-pi-ai patches

Four patches live in the same file, `@deepseek-ai/dsh-llm-pi-ai/lib/index.js`
(bundled inside `@deepseek-ai/dsh`).

| Diff | Against | What it carries |
| --- | --- | --- |
| `lib.index.js@0.3.0-rc.4.patch` | @deepseek-ai/dsh-llm-pi-ai@0.3.0-rc.4 | **pre-fix snapshot** (2026-12-26 sync, +100/-19, 6 hunks): opencode-camo UA, reasoning-only retry, pre-fix double-wrapped A18/A18b, finish.reason unwrap (A20). Retained for reference until the next source-machine sync; apply A18/A18b from the script, not this diff |
| `lib.index.js@0.2.1-rc.2.patch` | @deepseek-ai/dsh-llm-pi-ai@0.2.1-rc.2 | historical (+28/-5, 2 hunks): camo UA + reasoning-only retry only |

Replay scripts (idempotent; `--check` is read-only, `--revert` needs the
pristine backup the script itself wrote next to the target):

| Script | Edits | Notes |
| --- | --- | --- |
| `apply-pi-ai-camo-reasoning-rc3.mjs` | A3 opencode-camo + A4 reasoning-only | **sanitized**: gateway hosts are placeholders. Derives the camo UA from the request's own `baseURL` inside `requestHeaders(configured, options, baseURL, prepare)` (rc.3+ shape). Accepts `--dsh-root <dir>`; backup suffix `.pristine-pi-ai-rc3`. No `--revert` |
| `apply-dsml-text-leak-guard.mjs` | A18 + A18b DSML guard (flat failure v2) | adds `looksLikeDegradedToolCall`, `sanitizeDegradedSummary`, `degradedToolCallFailure` (flat `{ message, code }`), `dsml-guard-written-summary-sanitized`, `dsml-guard-flat-failure-v2`; accepts `--target <file>` or `--dsh-root <dir>`; strict structural `--check`, atomic writes, CRLF preservation, in-place upgrade preserving A20; backup suffix `.pristine-dsml` |
| `apply-piai-finish-envelope-guard.mjs` | A20 finish.reason unwrap | wraps `mapStopReason` returns and both finish-chunk builders with `unwrapFinishReason`; backup suffix `.pristine-envelope` |

All three target the default global install layout
(`~/npm-global/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`);
the camo script accepts `--dsh-root`, and the DSML guard accepts `--target` or
`--dsh-root`. Historical `--check` on the source machine (2026-12-26, core
0.3.0-rc.4, pre-fix): camo/reasoning 4/4 PATCHED, DSML ALL PATCHED,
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

## DSML degraded-tool-call guard (A18 / A18b, flat failure v2)

| | |
| --- | --- |
| Symptom | The relay occasionally returns native tool-call markup (DSML tags, full-width bars sometimes replaced by U+FFFD) as plain `content` with `finish_reason=stop`. The turn looks like "the model said nothing and the conversation ended"; no error event is raised and no retry happens |
| Fix (A18, v2) | `looksLikeDegradedToolCall(blocks)` accepts text-only or `thinking + text` completions (≤ 4000 text chars, no tool-call/other blocks), strips Markdown fenced/inline code spans in O(n), matches bounded DSML / `<tools>` / `<parameter name=` patterns, logs a `console.warn` **per degraded leak** (not once per process), and `degradedToolCallFailure()` returns a **flat** `{ message, code: EMPTY_RESPONSE_CODE }` wrapped exactly once by `mapStopReason` (`{ kind: "error", failure }`) |
| Fix (A18b, v2) | `sanitizeDegradedSummary()` handles `\uFF5C`, `\uFFFD`, and `|` delimiters, rewrites tags to `[DSML_TAG: action attr]`, replaces residual bars / replacement chars / angle brackets, and then truncates by Unicode code point (max 160) to avoid surrogate-pair splitting and length blow-up. Only `text` blocks enter the summary (`thinking` blocks are never leaked) |
| Markers | `dsml-text-leak-guard`, `dsml-guard-written-summary-sanitized`, `dsml-guard-flat-failure-v2`, `DSML_GUARD_MAX_TEXT` |
| Upgrade & check | `--check` validates helper structure, flat `degradedToolCallFailure` body, and `text`-filtered call site (rejects marker-only and legacy double-wrapped states). Re-running on legacy A18/A18b upgrades in place while preserving A20 `unwrapFinishReason(` wraps and `.pristine-dsml`. `--revert` refuses cleanly with exit 1 when no backup exists |

## finish.reason envelope unwrap (A20) — staged retirement candidate

| | |
| --- | --- |
| Symptom | `chunk.finish.reason` arrived as a doubly wrapped `{kind:"error", failure:{kind:"error", failure:{message, code:"EMPTY_RESPONSE"}}}` because pre-fix A18 returned a full finish object inside `failure:`. The outer object reached `LlmError.fromFailure`, which threw on `message: undefined` and swallowed `EMPTY_RESPONSE` |
| Fix | `unwrapFinishReason(reason)` peels nested `{kind:"error" …, failure:{…}}` envelopes (max depth 4) until the inner `LlmFailure`. Every `mapStopReason` return and both finish-chunk builders are wrapped |
| Markers | `unwrapFinishReason`, `ENVELOPE_GUARD_MISSING_MESSAGE` |
| Retirement plan (not removed in this PR) | A20 (along with `dsh-llm` A19 and A21) is **kept and regression-tested** with fixed A18 v2 (which stays compatible with A20's 10 wrapped returns). After the fixed A18/A18b runs in production with zero double-envelope errors, retire in a separate PR in order **A20 → A19 → A21** (note independent defects audited in those guards: A20 overwrites outer `kind` and mutates frozen failures; A19 bypasses `llmerrorGuardRecoverMessage()` in `fromFailure`; A21 is blocked by upstream `ownErrorCode` equality check and drops `failure.failure` recursion) |

A18/A18b/A20 are re-applied from their scripts, not from the reference diff, on
a new core version. All of these patches are wiped whenever `@deepseek-ai/dsh`
is upgraded. Re-apply by anchor (not line numbers), then `node --check` the
file and restart `dsh web`.
