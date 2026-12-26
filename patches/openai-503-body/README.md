# openai 503 body passthrough

| | |
| --- | --- |
| Target | `openai/core/error.mjs` (ESM runtime path) + `openai/error.js` (CJS, belt-and-braces), both under the installed `@deepseek-ai/dsh/node_modules` |
| Symptom | Upstream 503 queue responses surface as `503 status code (no body)`; the queue notice (`{code, message}`, e.g. "locked, please wait") is dropped |
| Root cause | Upstream sends a non-standard body `{code, message}` with no `error` wrapper. The JS OpenAI SDK's `APIError.generate()` only reads `errorResponse['error']`, so the body message is discarded |
| Fix | When there is no `error` object and `errorResponse['message']` is a non-empty string, use it as the message (+3 lines per file) |
| Verified on | openai@7.59.0 / @deepseek-ai/dsh 0.3.0-rc.4 (2026-12-26: `APIError.generate(503, {code: 503, message: 'queued, please wait'}).message` → `503 queued, please wait`); previously openai@7.19.0 / dsh 0.2.1-rc.2 (2026-10-20), openai@6.40.0 / dsh 0.2.0-rc.2, openai@6.26.0 / dsh 0.1.1-rc.2 |

Reference diffs: `error.mjs.patch` + `error.js.patch`, re-anchored to
**openai@7.59.0** (earlier revisions were anchored to 7.19.0). The historical
single diff against openai@6.26.0 is kept as
`openai-error-503-body@openai-6.26.0.patch`.

The 7.19.0 → 7.59.0 jump did not change `APIError.generate()`: the anchor line
`const error = errorResponse?.['error'];` is still unique, so the same three
lines are inserted right after it. `error.js.patch` is the CJS copy
(single-quoted strings).

## Usage

```powershell
./apply.ps1                                   # auto-detect dsh install
./apply.ps1 -DshRoot "path\to\@deepseek-ai\dsh"  # explicit
```

The script is idempotent (skips already-patched files), anchored by text rather
than line numbers, and runs `node --check` after inserting.
**Restart the DSH process afterwards** — ESM modules are cached per process.

## Manual verification

```powershell
node -e "import('file:///<dsh>/node_modules/openai/core/error.mjs').then(m => { console.log(m.APIError.generate(503, {code: 503, message: 'queued, please wait'}, undefined, new Headers()).message) })"
# expect: 503 queued, please wait
```

## Notes

- The patch is lost whenever `@deepseek-ai/dsh` is upgraded (its install
  reinstalls `node_modules`). Re-run `apply.ps1` after each upgrade.
- If `apply.ps1` throws `anchor not found`, openai's `generate()` changed
  upstream — check whether the fix landed upstream before re-deriving it.
