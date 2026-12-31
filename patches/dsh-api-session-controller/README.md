# dsh-api-session-controller patches

Two patches over the session-list pipeline, both bundled inside `@deepseek-ai/dsh`:

| Patch | Target packages | Files here |
| --- | --- | --- |
| Session list activity (A8) | `@deepseek-ai/dsh-llm-pi-ai`-independent: `@deepseek-ai/dsh-api-session-controller/lib/index.js` + `@deepseek-ai/dsh-session-query/lib/index.js` | `apply-session-activity.mjs`, `session-activity@0.3.0-rc.4.patch`, `session-list-metadata@0.3.0-rc.4.patch`, `heal-session-activity.py` |
| Conversation-first rendering (A16/A17) | client half `@deepseek-ai/dsh-api-session-controller/lib/client.js` | `apply-conversation-first-rc3.mjs` (current, for the minified rc.3+ file), historical `conversation-first@0.2.1-rc.5.patch` |

## Session list activity: schedule and goal deliveries count (A8)

| | |
| --- | --- |
| Target | host `dsh-api-session-controller/lib/index.js` (event admission + the `ctx.on('session/event')` hook that emits `api-session/activity`) and `dsh-session-query/lib/index.js` (`applySessionListMetadata` → `lastPromptAt` and `stateVersion`) |
| Symptom | A session driven by a DSH schedule or a persisted goal visibly refreshes its content, but the sidebar keeps showing the age of the last **human** prompt (e.g. "5天前" for a session whose scheduled run finished this morning) and never bubbles up the list |
| Root cause | 0.2.1 era: row time is `updatedAt = max(header.createdAt, sessionListMetadata.lastPromptAt)`, and the projection only advanced on `user/message` with `source.kind === 'user'`; schedule/goal deliveries (and, in 0.3.0-rc.4, their event admission) were folded into the transcript but not into list metadata. The live-reorder signal `api-session/activity` carried the same single-kind gate |
| Fix | 0.2.1: accept `schedule` next to `user`. 0.3.0-rc.4: also admit events whose source is `schedule` when they carry content, let the activity hook fire for `user` / `schedule` / `goal`, relax `lastPromptAt` in session-query the same way, and bump `stateVersion: 1` → `3` |
| Verified on | `@deepseek-ai/dsh` 0.3.0-rc.4 (2026-12-26: `apply-session-activity.mjs --check` → both targets PATCHED). Earlier: dsh 0.2.1-rc.2 / controller 0.2.1-rc.2 (2026-10-26) |

Reference diffs (current, core 0.3.0-rc.4):

- `session-activity@0.3.0-rc.4.patch` — `dsh-api-session-controller/lib/index.js`, 2 hunks:
  - A8-admitted: `event.data.source.kind === "schedule" && event.data.content.length > 0 ||`
    added to the `user/message` admission predicate;
  - A8-activity: marker `/* 2026-12-12 local patch: schedule/goal counts as activity (api-session/activity) */`
    and the kind list allows `user`, `schedule`, `goal`.
- `session-list-metadata@0.3.0-rc.4.patch` — `dsh-session-query/lib/index.js`, 2 hunks:
  - `lastPromptAt` projection allows `user`/`schedule`/`goal`
    (marker `/* 2026-12-12 local patch: schedule/goal counts as activity (lastPromptAt) */`);
  - `stateVersion: 1` → `stateVersion: 3` (marker `/* … (stateVersion) */`).

Historical diffs kept for the record: `session-list-activity@0.2.1-rc.2.patch`
(+2 lines, `source.kind === 'schedule'` next to `'user'` in the same two
predicates), `session-list-metadata-only@0.2.1-rc.2.patch` (if present), and the
earlier `apply.mjs` from that era. The 0.3.0-rc.4 scripts are the live ones.

### Why `stateVersion` is bumped on 0.3 and was not on 0.2.1

On 0.2.1 the projection was left at `stateVersion: 1` so existing cached rows
stayed valid and self-corrected on their next delivery. On 0.3.0-rc.4 the
projection's semantics changed (three source kinds + schedule admission), so the
version is bumped to 3 to invalidate stale cached rows. Cold rows and the live
index are then rebuilt from session logs on demand.

### Usage

```bash
node apply-session-activity.mjs --check [--dsh-root <dir>]  # read-only, both targets
node apply-session-activity.mjs [--dsh-root <dir>]          # cross-package atomic apply / upgrade
node apply-session-activity.mjs --revert [--dsh-root <dir>] # atomic restore of both targets from .pristine-session-activity
```

Safety guarantees and boundaries:

- Explicit `--dsh-root <dir>` never falls back silently to global installs; auto-detection requires both targets under the same `@deepseek-ai/dsh` root.
- `--check` validates exact code across all 3 hunks (`PATCHED` / `LEGACY` / `PENDING` / `CONFLICT` / `MARKER_ONLY` / `MISSING` / `AMBIGUOUS*(n)`), rejecting Tab-comment marker-only fake greens, `stateVersion: 2`, and `schedule`-only predicates without `goal`; legacy states upgrade in place to canonical `2026-12-12` (`stateVersion: 3` + `goal`).
- Writes run in two phases across both packages (preflight + writability + `openSync(O_CREAT|O_EXCL)` staged temp files + exclusive `.pristine-session-activity` backups only for fully `PENDING` files + rename with rollback on partial failure), decoding UTF-8 strictly while preserving BOM, per-hunk LF/CRLF, file modes, and symlinks, and automatically breaking pnpm hard links.
- `continuation.ts` (`A8-admitted`) governs manual continuation eligibility and is intentionally excluded from `apply-session-activity.mjs`.
- Covered offline (zero external tarballs) by `tests/session-activity.test.mjs`.
- `heal-session-activity.py` is a standalone legacy remediation for rows frozen before the patch (**do NOT run it while `dsh web` is running** — it races with the live host and uses non-atomic writes).
- After applying or reverting, **restart `dsh web`** — both targets are host-side modules loaded once at process start.

### Behaviour change (accepted)

Background schedules and goals now push their session to the top of the sidebar
and refresh its relative time. If you prefer "list time = last human prompt",
do not apply it. The wire schema description may still say
"Latest human-authored prompt time" — cosmetic.

## Conversation-first rendering (A16/A17)

Opening a session by id from a fresh tab waited for the full `session/list`
(multi-MB) before rendering, because (1) `manager.resolveTarget()` throws
`sessions.retain: unknown session` for any id missing from the list summaries,
and (2) `projectList()` only built placeholder rows for subagent addresses, so
a retained top-level session had no row in `ListSnapshot.byId` and the
workspace never mounted the main view.

The patch (client half, 5 self-marked anchors, effective on page refresh
without restart):

- A16 — allow `^session-` ids through `resolveTarget()`;
- A17a — build placeholder rows for retained top-level sessions too;
- A17b — conditional expansion of `parentId`/`origin`;
- A17c — re-project for any retained id missing a row;
- A17d — placeholder `updatedAt: Date.now()` in `apply-conversation-first-rc3.mjs`
  (avoids "56 years ago" side-bar artifacts until the real list arrives; the
  historical `0.2.1-rc.5` script used `lastPromptAt ?? Date.now()`, whereas in
  the minified `rc.3+` `previous ?? { ... }` branch `previous?.updatedAt` is
  always `undefined` and has been removed to stay equivalent to prior `rc3`
  `Date.now()` behavior without introducing `projectionValues?.sessionListMetadata?.lastPromptAt` reads).

Measured (0.2.1-rc.5, 2026-10-26): first paint of a deep-linked session
7.16 s → 1.08–1.39 s while `session/list` still took 6–7 s.

Reference diff: historical `conversation-first@0.2.1-rc.5.patch` against the
**unminified** 0.2.1-rc.5 client (historical script `apply-conversation-first.mjs`
is kept for `0.2.1-rc.5` reference only). Since core 0.3.x the same file ships
minified, so the live replayer is `apply-conversation-first-rc3.mjs` (5
exact-match edits, `--check` / `--revert` / `--dsh-root` / `--target`,
atomic `wx` writes preserving mode/symlinks and leaving unrelated line endings
untouched, strict UTF-8 decoding, regular-file `.pristine-cf` checks with
binary-safe revert refusing missing or non-regular backups, backup creation
restricted to fully pristine `5/5 PENDING` targets, exact-code check rejecting
marker-only, coexisting `CONFLICT`, ambiguous duplicates, and legacy `A17d`,
and in-place upgrade preserving `.pristine-cf`); markers
`A16 conversation-first` / `A17 conversation-first`. Covered offline by
`tests/conversation-first-rc3.test.mjs`. Historical `--check` on core
0.3.0-rc.4 (2026-12-26, pre-hardening): 5/5 PATCHED.
