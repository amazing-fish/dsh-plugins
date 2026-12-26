# Upgrade compatibility assessment — 2026-12-26

Baseline: **@deepseek-ai/dsh 0.3.0-rc.4** (bundled copies of
dsh-llm-pi-ai / dsh-llm / dsh-api-session-controller / dsh-session-query /
dsh-session-format-v0-to-v1 / dsh-cua-windows all 0.3.0-rc.4; openai 7.59.0;
@earendil-works/pi-ai 1.10.0). Profile: dsh-mnemon 0.5.72, provider-hindsight
0.5.11, source-memory-spaces 0.5.42, source-runtime 0.5.30, dsh-win-bash 0.4.32,
dsh-context 0.97.0, dsh-piano-nav 1.6.0, @anionex/dsh-vision-toolkit 0.1.56,
@linxin666/dsh-agents 0.4.32.

Source-machine machine report at sync time: `check-patches.ps1` **47/47 OK**.
That is a historical report, not a repository verification run. This file
replaces the 2026-11-14 assessment (baseline core 0.2.1-rc.5 / openai 7.19.0 /
32/32 OK; upstream 0.2.2-rc.1).

## Gap summary (what was ported or retired between the two assessments)

| Group | Then (2026-11-14) | Now (2026-12-26) |
| --- | --- | --- |
| A (core bundle) | 0.2.1-rc.5 shapes | 0.3.0-rc.4 shapes; all A patches re-verified by `--check` / hash; three new guards A19 (dsh-llm LlmError empty message), A20 (finish.reason unwrap), A21 (adapterFailure unwrap) and A18b (DSML summary sanitization) added; **A22** new (native rebuild of dsh-cua-windows) |
| A6 descriptor/cron | patched locally | **upstreamed** — 0.3.0-rc.4 carries `SUBAGENT_DESCRIPTOR_VERSIONS`; only A5 remains in the v0→v1 diff |
| B12 dsh-context | 0.84.1 full-data baseline guard | guard re-pinned to **0.97.0** (two SHA-256); slim recipe withdrawn since 2026-11-14 |
| B13 win-bash | verified source only, not deployed | **deployed** on 0.4.32 with the pooled-runtime port (v2 lease + `sweepIdle`, `apply-shell-gc-0.4.32.mjs`) |
| B4/B5/B10 mnemon | 0.5.33 / 0.5.6 / 0.5.22 | re-ported to **0.5.72 / 0.5.11 / 0.5.42**; recall timeout diff now `cordis.patch.yml@0.5.72.patch` |
| E (profile config) | not tracked here | E1 retry floors (ads, wangzaixingqiu), E2 `agent-team` `defaultEnabled: true` with restated `maxTasks: 256` |

## Per-patch exposure

### Group A — bundled inside `@deepseek-ai/dsh` (wiped by every core upgrade)

| Item | Target file / anchor shape | Fragility | Porting precedent | Next-upgrade estimate |
| --- | --- | --- | --- | --- |
| A1/A2 openai 503 body | `openai/core/error.mjs` + `error.js`: `const error = errorResponse?.['error'];` | low-medium (SDK internals) | anchored on 6.26.0 → 7.19.0 → 7.59.0 without semantic change | low risk; re-run manual `APIError.generate(503, {code, message})` probe |
| A3 opencode-camo UA | `dsh-llm-pi-ai/lib/index.js` → `requestHeaders(configured, options, baseURL, prepare)` | medium: signature moved from `(configured, options)` (0.2.1) to 4-arg rc.3+ form; minified/renamed internals | `apply-pi-ai-camo-reasoning-rc3.mjs` rewritten for rc.3+; 4/4 anchors on rc.4 | medium; check `requestHeaders` arity first |
| A4 reasoning-only retry | same file → `mapStopReason` empty-content branch | low-medium | anchor text stable since 0.2.x (`message.content.length === 0` branch) | low |
| A18/A18b DSML degraded-tool-call guard | same file → `mapStopReason` text-only output path | medium-high: depends on helper bodies injected by the script (`looksLikeDegradedToolCall`, `sanitizeDegradedSummary`) | `apply-dsml-text-leak-guard.mjs` idempotent, marker `dsml-text-leak-guard`; 0.3.0-rc.4 ALL PATCHED | high-touch if upstream changes `mapStopReason` returns; re-run script then `--check` |
| A20 finish.reason unwrap | same file → `mapStopReason` returns + both finish-chunk builders (10 wrapped returns) | medium-high (many small return sites) | `apply-piai-finish-envelope-guard.mjs`; 10/10 on rc.4 | high-touch; verify wrapped-return count |
| A19 LlmError empty-message guard | `dsh-llm/lib/index.js` constructor + helper | medium (class internals) | `apply-llmerror-empty-message-guard.mjs`; ALL PATCHED on rc.4 | medium |
| A21 adapterFailure unwrap | same file → `normalizeLlmFailure` | medium | `apply-llm-adapterfailure-envelope-guard.mjs`; ALL PATCHED on rc.4 | medium |
| A5 v0 summary tolerance | `dsh-session-format-v0-to-v1/lib/index.js` two branches | low; 0.3.0-rc.4 form is the collapsed `if (source["summary"] !== void 0)` | `apply-a5-summary-compat-rc4.mjs` (rc.4 shape; older rc.2 file no longer byte-identical) | low; file changed upstream from rc.3 on, so re-anchor each time |
| A8 schedule/goal activity | `dsh-api-session-controller/lib/index.js` (admission + `api-session/activity` hook) **and** `dsh-session-query/lib/index.js` (`lastPromptAt` + `stateVersion: 3`) | medium: two packages, now also a projection version bump | `apply-session-activity.mjs` (both targets, four states per hunk); PATCHED rc.4 | medium; check whether upstream natively counts goal/schedule |
| A9 conversation-first (A16/A17) | `dsh-api-session-controller/lib/client.js` client half, minified since rc.3 | high anchor fragility (minified single-line code) | `apply-conversation-first-rc3.mjs` with 5 exact-match edits (A16, A17, A17c, A17d); 5/5 on rc.4; historical readable diff rc.5 | high-touch; readable reference diff must be regenerated per version or dropped in favour of the script |
| A22 cua-ax-nopattern | `dsh-cua-windows/native/bin/win-x64` 39-file payload, hash-pinned 0.3.0-rc.4 | binary: any version change → exit 3 | `apply-cua-ax-nopattern.mjs` + archive `~/.dsh/patches/patched/dsh-cua-windows@0.3.0-rc.4-ax-nopattern/`; 39/39 | retire if upstream stops reading TextPattern in snapshots; else port `source/fix.patch` to new tag and rebuild |

### Group B — profile packages (wiped by `pnpm install` / plugin update)

| Item | Target / version | Fragility | Notes |
| --- | --- | --- | --- |
| B4 recall timeout 120000 | `dsh-mnemon/cordis.patch.yml` shipped value (10000 on 0.5.72) + profile override row | low | `cordis.patch.yml@0.5.72.patch`; profile row replaces entire config |
| B5 provider-hindsight sync retain | `dsh-mnemon-provider-hindsight@0.5.11` `remember()` whole method | high: rewritten for 0.5.6 (HttpMemoryProvider base) then re-ported 0.5.11 | `provider-hindsight-sync-retain@0.5.11.patch` (+43/-11); 4xx-only fallback to async |
| B10 bounded fan-out | `dsh-mnemon-source-memory-spaces@0.5.42` `search()` | medium-high: insertion of `mapBounded` + replacement of `Promise.all` call site | `memory-spaces-bounded-fanout@0.5.42.patch`; load-bearing, twice wiped historically |
| B11 schedule native | core `package.json` includes `dsh-tool-schedule`; experimental bundle retired | none (sentinel) | — |
| B13 win-bash shell GC | `@linxin666/dsh-win-bash@0.4.32` pooled runtime | high: class rewritten upstream (run → run + runSerialized, pool records) | `apply-shell-gc-0.4.32.mjs` v2 lease; ALL PATCHED; no `gcUncertain` in this variant |
| B12 dsh-context full-data baseline | profile `dsh-context@0.97.0` `lib/index.js` + `lib/client.js` exact SHA-256 | exact-match only; other versions fail | `patch-0.97.0.mjs --check` → FULL_DATA_UNPATCHED. Slim withdrawn; never re-enable |
| B1/B14 piano | `dsh-piano-nav@1.6.0` | low (mostly upstreamed / marker sentinels) | `lib/index.js` and `lib/client.js` byte-identical to the official 1.6.0 tarball |
| B2/B3 hindsight windowsHide | `@vectorize-io/hindsight-coding-agents` | none (upstreamed sentinel) | — |
| B6 mnemon branches | `dsh-mnemon-source-runtime@0.5.30` native | none (upstreamed sentinel) | package byte-identical |
| B7 vision-toolkit retryPolicy | `@anionex/dsh-vision-toolkit@0.1.56` | none (sentinel) | fixed upstream ≥0.1.40; only the `providerRetryPolicy` presence is checked, package not diffed at sync time |

### Groups C / D / E — outside npm packages

| Item | Where | Notes |
| --- | --- | --- |
| C (Python daemon side) | hindsight-api-slim 0.9.2 (ONNX chunks/threads, length-sorted rerank) | lost only on Python env recreation; see `hindsight-api-engine/` |
| D D1 start-daemon rerank cap | `~/.hindsight/start-daemon.cmd` `RERANKER_MAX_CANDIDATES_MID=192` | machine-local; listed in the local index only |
| E1 retry floors | profile `retryPolicy` rows for providers `ads` and `wangzaixingqiu` | config only; next host restart |
| E2 agent-team default on | profile `agent-team` row `maxTasks: 256, defaultEnabled: true` | new top-level sessions after restart; existing sessions keep saved `team/mode` |

## Risk ranking for the next core upgrade

1. **A9 conversation-first** — minified client anchors; highest chance of drift.
2. **A20 + A18/A18b in dsh-llm-pi-ai** — many injected sites in one file; re-run the three scripts in order (camo/reasoning, DSML, finish-envelope) and check the wrapped-return count.
3. **A22 native payload** — hard version pin; decide retire vs rebuild.
4. **A8 two-package activity patch** — controller and session-query must move together; stateVersion is now 3.
5. **A21 / A19 dsh-llm**, **A5**, **A3/A4**, **A1/A2** — routine anchor checks.
6. Profile side: B5 and B10 (mnemon reinstall waves), B13 on the next win-bash release, B12 re-pin on any dsh-context version bump.

## Pre-flight checklist for the next core upgrade

1. `npm pack` the new `@deepseek-ai/dsh` and diff each patched bundled file against its pristine copy (`--check` on every script first — do not trust markers alone).
2. Re-apply in dependency order: openai (A1/A2) → pi-ai (A3/A4, A18/A18b, A20) → dsh-llm (A19, A21) → session-format (A5) → session-activity (A8 both packages) → conversation-first (A9, after page refresh) → cua-windows (A22 rebuild or retire).
3. `node --check` each edited file; run the openai 503 probe; re-run `check-patches.ps1` (expect 47/47).
4. On the profile side after any `pnpm install`: re-apply B4/B5/B10/B13 by script, refresh B12 baseline hashes if dsh-context moved, and re-run the profile `--check` of each.
5. Restart `dsh web` only in a maintenance window: the host caches ESM modules, the profile config (E1/E2, mnemon, agent-team) and the win-bash class; client-half patches need only a page refresh.
6. Retire a patch the moment upstream carries the behaviour (verify by reading the pristine package); never re-apply a withdrawn recipe (B12 slim).
