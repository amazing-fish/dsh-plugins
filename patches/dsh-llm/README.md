# dsh-llm patches

Two small additive guards in `@deepseek-ai/dsh-llm/lib/index.js` (bundled in
`@deepseek-ai/dsh`). Reference diff: `lib.index.js@0.3.0-rc.4.patch`
(+40/-5, 5 hunks) against the official **0.3.0-rc.4** package.

## A19 — LlmError empty-message recovery

| | |
| --- | --- |
| Symptom | A turn fails with `LlmError message must be a non-empty string`; the real cause (e.g. `EMPTY_RESPONSE` from the degraded-tool-call guard) is lost |
| Root cause | The failure was wrapped once too often, so the `LlmFailure` handed to the `LlmError` constructor has `message: undefined` and the constructor's own validation throws a second error |
| Fix | `llmerrorGuardRecoverMessage(message, options)` recovers readable text from `options`/`cause` when `message` is not a non-empty string, otherwise a placeholder; the constructor warns once and keeps the original code. Normal path unchanged |
| Script | `apply-llmerror-empty-message-guard.mjs` (`--check` / `--revert`, backup `.pristine-llmerror`) |

## A21 — adapterFailureChunk envelope unwrap

| | |
| --- | --- |
| Symptom | `adapterFailureChunk(error, signal)` → `normalizeLlmFailure(error)` returns the fallback `LLM adapter failed` / `UNKNOWN` because `failureSnapshot(value)` rejects the wrapped error; again the retryable code is swallowed |
| Fix | `unwrapAdapterFailure(error)` walks `error.failure` / `error.cause` (max depth 5, cycle-safe) to the first valid failure snapshot; `normalizeLlmFailure` uses `ownFailureSnapshot(error) ?? unwrapAdapterFailure(error)`, falling back to the stock logic only when nothing is found |
| Script | `apply-llm-adapterfailure-envelope-guard.mjs` (`--check` / `--revert`, backup `.pristine-adapterfailure`) |
| Markers | `llm-adapterfailure-envelope-guard`, `unwrapAdapterFailure`, `LLMERROR_GUARD_MISSING_MESSAGE` |

Both scripts target the default global install layout and were `--check`-verified
against core 0.3.0-rc.4 on 2026-12-26 (both ALL PATCHED). Wiped on every
`@deepseek-ai/dsh` upgrade; re-apply by script, `node --check`, restart.
