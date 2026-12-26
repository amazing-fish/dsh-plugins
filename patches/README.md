# patches

> **LIVE — mirror synced 2026-12-26** (unarchived; issue tracker is the patch
> ledger, e.g. [#18](../issues/18)). The authoritative, always-current copy is
> still `~/.dsh/patches` on the source machine (`PATCHES.md` is the index,
> `check-patches.ps1` the verifier: **47/47 OK** at sync time, core
> `0.3.0-rc.4`). That machine report is not a repository verification run.
> Patches exist here as sanitized reference diffs, replay scripts and
> upgrade-companion docs; post-snapshot changes are back-filled on each sync.

Environment patches for bundled dependencies of DeepSeek Harness (and its
memory stack) that are too small to ship as plugins but too annoying to lose
on every upgrade / reinstall. None of these are npm packages — they are
applied directly to installed files, anchored by text (never line numbers).

All `*.patch` files here are **reference diffs**: `a/` is the pristine
published package, `b/` is the patched local file. Re-apply by anchor and run
`node --check` (JS) or `python -m py_compile` (Python) afterwards. Where a
patch family has been ported across versions, the file name carries the version
(`@<pkg-version>`); only the un-suffixed (or newest) anchor is live, the rest
are kept for the record.

## Index

| Patch | Package / version anchor | Status |
| --- | --- | --- |
| [openai-503-body](./openai-503-body) — pass a non-standard 503 `{code, message}` body through as the error message | openai@7.59.0 (bundled in @deepseek-ai/dsh 0.3.0-rc.4) | active |
| [dsh-llm-pi-ai](./dsh-llm-pi-ai) — opencode-camo UA, reasoning-only retry, DSML degraded-tool-call guard (A18/A18b), finish.reason unwrap (A20) | @deepseek-ai/dsh-llm-pi-ai@0.3.0-rc.4 | active |
| [dsh-llm](./dsh-llm) — LlmError empty-message recovery (A19) + adapterFailureChunk unwrap (A21) | @deepseek-ai/dsh-llm@0.3.0-rc.4 | active |
| [dsh-api-session-controller](./dsh-api-session-controller) — schedule/goal count as session activity (list time + order + live reorder); conversation-first rendering | @deepseek-ai/dsh-api-session-controller@0.3.0-rc.4 + @deepseek-ai/dsh-session-query@0.3.0-rc.4 | active |
| [dsh-session-format-v0-to-v1](./dsh-session-format-v0-to-v1) — v0 summary outside notice form tolerated | @deepseek-ai/dsh-session-format-v0-to-v1@0.3.0-rc.4 | active (summary only; descriptor/cron part upstreamed) |
| [dsh-mnemon](./dsh-mnemon) — recall timeout 120s, provider-hindsight sync retain, bounded fan-out, hot-memory limits 51200/8192, per-workspace storage scope | dsh-mnemon@0.5.72, dsh-mnemon-provider-hindsight@0.5.11, dsh-mnemon-source-memory-spaces@0.5.42 | active |
| [dsh-context](./dsh-context) — retain complete upstream data; slim recipe withdrawn; exact official-baseline guard | dsh-context@0.97.0 | **full-data baseline guard only; no slimming benefit claimed** |
| [dsh-cua-windows](./dsh-cua-windows) — A22 accessibility snapshot: drop the TextPattern read that can crash the native helper on Chromium/Edge | @deepseek-ai/dsh-cua-windows@0.3.0-rc.4 | active on source machine (locally rebuilt native payload; source patch + manifest only, binaries not committed) |
| [dsh-win-bash-shell-gc](./dsh-win-bash-shell-gc) — v2 idle shell reclamation with an execution lease ([#18](https://github.com/amazing-fish/dsh-plugins/issues/18)) | @linxin666/dsh-win-bash@0.4.32 | active on source machine; historical 0.4.8/0.4.18 script + diffs kept and covered by `tests/shell-gc.test.mjs` |
| [UPGRADE-COMPAT](./UPGRADE-COMPAT.md) — per-patch upgrade exposure, anchor fragility, porting precedents, next-core pre-flight checklist | baseline core 0.3.0-rc.4 (2026-12-26) | maintained |
| [hindsight-api-engine](./hindsight-api-engine) — ONNX chunking/threads, length-sorted rerank | hindsight-api-slim==0.9.2 | active |
| [flashrank-int8-map](./flashrank-int8-map) — bge-zh int8 model map | FlashRank==0.2.10 | active |
| [dsh-sm-context-piano](./dsh-sm-context-piano.md) | managed as a fork of hjj345345/dsh-sm-context-piano | fork |

### Profile-layer config patches (E group — no diff file; live only in `~/.dsh/profiles/<p>/cordis.patch.yml`)

These are not package edits and are not reproduced in this repository. They are
listed so the mirror reflects what the source machine's verifier actually checks.

- **E1 — provider retry policy floors.** The profile restates `retryPolicy` for
  two model providers (`ads`, `wangzaixingqiu`): `mode: normal`, a raised
  `maxRetries` and `backoff.maxDelayMs` floor, and the six retryable codes
  `EMPTY_RESPONSE`, `INVALID_TOOL_ARGUMENTS`, `RATE_LIMIT`, `SERVER`,
  `TIMEOUT`, `TRANSPORT` kept intact. Config-class change: takes effect on the
  next host restart.
- **E2 — native agent-team on by default** ([#27](https://github.com/amazing-fish/dsh-plugins/issues/27)). `- id: agent-team` with
  `config: { maxTasks: 256, defaultEnabled: true }`. The shipped bundle mounts
  `agent-team` with `maxTasks: 256` only, and its schema defaults
  `defaultEnabled` to `false`, so every new root session starts with Team
  collaboration off. A profile row replaces the whole `config`, so `maxTasks`
  must be restated alongside `defaultEnabled`. Applies to new top-level
  sessions created after a `dsh web` restart; existing sessions keep their
  saved `team/mode` selection.

### Upstreamed / retired (kept for the record)

- **hindsight-coding-agents daemon `windowsHide`** — upstreamed: 0.8.1+ ships
  `windowsHide: true` on all daemon spawns, so the patch is an in-place
  verification on pristine 0.8.x rather than an edit (verified on a fresh
  install with no local patch applied, 2026-10-15). 0.7.0-era reference diff
  kept in [hindsight-coding-agents](./hindsight-coding-agents).
- **openviking-dsh-memory-plugin auto-memory off** — obsolete on ≥0.5.25: the
  plugin was restructured (`AUTO_MEMORY` gate removed, auto hooks moved to
  `runtime.capture` / `injectStartupProfile`), so the old anchor no longer
  exists; see the package README for the retirement record.
- **Experimental schedule bundle** — retired: since **dsh 0.2.1** schedule
  ships natively (`dsh-schedule` + `dsh-tool-schedule` + `dsh-client-ui-schedule`,
  mounted directly by the `@deepseek-ai/dsh-web-app` bundle as `id: schedule`
  and `id: ui-schedule`). Listing
  `@deepseek-ai/dsh-experimental-schedule-bundle` in a profile's `bundles` is
  now **silently pruned by profile sanitization at startup** — expected
  convergence, not a wiped patch.
- **dsh-mnemon budget per workspace** — upstreamed natively in
  `dsh-mnemon-source-runtime` ≥ 0.5.14 (branches mechanism: writes carry
  `entry.branches`, projections filter MEMORY.md entries by git branch,
  budget accounting over the filtered set). No patch needed anymore.
- **vision-toolkit providerRetryPolicy** — fixed upstream
  (`@anionex/dsh-vision-toolkit` ≥ 0.1.40); current profile ships 0.1.56 and
  keeps it as a no-regression sentinel only.
- **Subagent descriptor v2→v3 + cron/change compatibility** (former A6) —
  upstream now carries `SUBAGENT_DESCRIPTOR_VERSIONS` natively in
  `dsh-session-format-v0-to-v1@0.3.0-rc.4`; historical diff in
  [dsh-session-format-v0-to-v1](./dsh-session-format-v0-to-v1).
- **dsh-context slim-headers (B12)** — withdrawn. The complete headers/detail
  round trip was never implemented; the guard only certifies the exact official
  full-data package bytes. See [dsh-context](./dsh-context).
- **dsh-cron-scheduler** — retired with dsh 0.2.0 (depended on the removed
  `snapshotEvents()` API; task persistence lived in session logs and died on
  session rebases). Scheduling is native since dsh 0.2.0/0.2.1. The retired
  six-fix patch is archived as
  [dsh-cron-scheduler@0.1.0-retired.patch](./dsh-cron-scheduler@0.1.0-retired.patch).

## Wipe conditions (why this exists)

Any of the following restores pristine package files and silently wipes the
patches — no error, no warning:

- `@deepseek-ai/dsh` upgrade (global side — the bundled A-group packages)
- `pnpm install` / plugin update in a profile (profile side; version bumps are
  **not** required — relinking from the store alone restores pristine content)
- Python env recreation (daemon side)

Profile-layer config rows (D/E groups) survive reinstalls of packages but are
overwritten by anything that rewrites the profile's `cordis.patch.yml`.

After any install/upgrade, consult the current package-specific instructions.
Do not treat markers or this index as proof of installation, or blindly
re-apply withdrawn patches. B12 uses an exact full-data baseline check; B13
(0.4.32) requires its complete v2 check. Disk state does not prove a running
host loaded the code. Plan any required restart around active work.

## Conventions

- Reference diffs are anchored to exact published versions (see each README's
  "Verified on" line). On version drift, re-derive by anchor, not line numbers.
- `node --check` / `py_compile` after every re-apply; restart the owning
  process (ESM/daemon state is cached).
- Sanitization: diffs and scripts must never carry private registry URLs,
  tokens, internal hostnames, or local absolute paths. Gateway hosts in the
  opencode-camo patches are placeholders on purpose — substitute your own.
  Binary rebuilds (dsh-cua-windows) stay in the machine-local archive
  `~/.dsh/patches/patched/`; only the source patch, manifest hashes and README
  are committed here.
- Porting a patch to a new package version: fetch the new pristine package and
  replay the old `pristine → patched` edit chunks onto it by **exact unique
  text match** (an opcode replayer, not hand-edited anchors). A chunk that
  matches zero or several times must abort. Confirm the port by diffing the
  result against the new pristine: the patch signature (`+N/-M`) should be
  unchanged when the semantics did not change.
- Before a core upgrade, resolve plugin compatibility **offline**: the core
  ships `evaluatePluginCompatibility(manifest, exemptions, runtimeVersion)` in
  its `dsh-app-boot` package, so every profile plugin can be checked against
  the target version without installing it.
