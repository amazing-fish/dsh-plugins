# dsh-win-bash — idle shell reclamation (B13)

Persistent shells are keyed by the calling agent and normally released on
`agent/disposed`, which is not the same as a subagent finishing a turn. The
original incident and memory measurements are recorded in [issue #18](https://github.com/amazing-fish/dsh-plugins/issues/18).

| Artifact | Target | Status |
| --- | --- | --- |
| `apply-shell-gc-0.4.32.mjs` + `shell-gc@0.4.32.patch` | `@linxin666/dsh-win-bash@0.4.32` | **current**: execution lease on the pooled-shell runtime (v2 semantics) |
| `apply-shell-gc.mjs` + `shell-gc@0.4.8.patch` / `shell-gc@0.4.18.patch` | @linxin666/dsh-win-bash@0.4.8 / 0.4.18 | historical v2 for the pre-pool class; kept, covered by `tests/shell-gc.test.mjs` |

## v2: execution is not idleness

The original B13 used only the timestamp of the last completed command. Another
owner's call could therefore kill a command still running for 30 minutes, or a
new command could grab a shell that was just judged idle. v2 acquires an owner
execution lease **before work starts**, releases it in `finally`, and excludes
active owners from idle reclamation. It rechecks both the lease and the shell
identity after every asynchronous termination, so a newly active or replaced
shell is not killed.

Idle/exited shells are still reclaimed by `ensure()`. The caller's own shell
stays intact. Default idle time remains 30 minutes (`DSH_WIN_BASH_IDLE_MS` may
override). There is no timer, scheduler, or new process. Upstream command
abort/timeout and explicit disposal behaviour remain unchanged.

## 0.4.32 pooled runtime (current)

`@linxin666/dsh-win-bash@0.4.32` replaced the single-shell class with a pool
keyed by owner and split `run()` into `run` + `runSerialized` (the per-owner
serial queue). The hardened port lives in **`apply-shell-gc-0.4.32.mjs`** (the
old script refuses this shape). Reference diff `shell-gc@0.4.32.patch`: 4 hunks,
marker `B13 active-run lease v2 (0.4.32)`.

What it does in the 0.4.32 source (true v2 semantics restored):

- shell records gain `lastUsedAt: this.now()`;
- inside `runSerialized`, acquires a per-owner lease in a lazily initialized
  `this.activeRuns` `Map` **before** `await this.ensure(...)` can yield to
  another owner, avoiding an unverified class-field anchor;
- sets `commandFinished = true` once `frame.outcome !== void 0` so post-outcome
  serialization failures do not mark a shell uncertain;
- catches I/O failures before completion on live shells and sets sticky
  `shell.gcUncertain = true` (reclaimed only after `shell.exited` becomes true);
- in `finally`, decrements/deletes the owner lease and refreshes `lastUsedAt`
  only if `this.shells.get(owner) === shell`;
- `ensure(owner, …)` starts with `await this.sweepIdle(owner);` — idle and
  exited shells are reclaimed on demand, skipping the caller's own shell;
- `async sweepIdle(keep)`: validates `DSH_WIN_BASH_IDLE_MS` as a finite positive
  number (falling back to 1800000 ms on `-1`, `0`, `NaN`, `Infinity`, or empty
  string), skips non-finite `lastUsedAt` or clock `NaN`, checks
  owner/lease (`get > 0`)/identity/`gcUncertain`/idle synchronously right before
  deleting each entry and awaiting `terminate(shell, "idle reclamation")` inside
  `try/catch` (so one failed teardown logs a warning without aborting the sweep
  or caller `ensure()`), eliminating the earlier two-pass TOCTOU window where
  replacement or newly active shells could be killed.

```powershell
node apply-shell-gc-0.4.32.mjs --check [--target <file>]  # read-only; exact code + CONFLICT/LEGACY check
node apply-shell-gc-0.4.32.mjs [--target <file>]          # apply or in-place upgrade from legacy 0.4.32
node apply-shell-gc-0.4.32.mjs --revert [--target <file>] # atomic byte-safe restore from .pristine-shell-gc
```

CLI and filesystem safety guarantees:

- accepts `--target <file>` (default:
  `%USERPROFILE%\.dsh\profiles\web\node_modules\@linxin666\dsh-win-bash\lib\index.js`),
  rejects `--check --revert`, missing/duplicate/unknown arguments, and directory
  targets;
- decodes strictly with UTF-8 fatal mode while preserving leading BOM bytes and
  leaving unrelated line endings untouched (per-hunk LF/CRLF matching);
- checks all 4 hunks simultaneously for `PATCHED` / `LEGACY` / `PENDING` /
  `CONFLICT` / `MARKER_ONLY` / `MISSING` / `AMBIGUOUS*(n)` and supports in-place
  upgrade from the earlier 0.4.32 patch without overwriting `.pristine-shell-gc`;
- creates `.pristine-shell-gc` exclusively (`O_CREAT | O_EXCL`) only on fully
  pristine `4/4 PENDING` targets, validating regular-file backup paths with
  `lstatSync` (rejecting symlinks, directories, and special files);
- writes via same-directory `openSync(O_EXCL)` random temp file + `renameSync`
  (both apply and `--revert`), automatically breaking pnpm NTFS/POSIX hardlinks
  so linked store cache copies are not mutated further (and logging an `INFO:`
  note when `nlink > 1`). Historical `--check` on the source machine
  (2026-12-26, win-bash 0.4.32, core 0.3.0-rc.4): pre-hardening 0.4.32 patch
  (detected as `4/4 LEGACY` by this hardened script; live file had `nlink === 2`
  linked to the pnpm store from the prior in-place write on 2026-12-21).

## Historical: 0.4.8 / 0.4.18 script

`apply-shell-gc.mjs` supports the official **0.4.8 and 0.4.18** source shapes,
including the latter's `temp` field, and exports `checkSource` / `patchSource`
/ `main` for the tests. Complete original B13 v1 patches can migrate; unknown or
incomplete patch shapes fail before writing. `--target` selects the file,
`--check` / `--revert` as above. Without `--target` it uses the same default
profile path. `--check` checks all v2 anchors, not merely a marker. Application
preserves an exact pre-v2 snapshot at `index.js.before-shell-gc-v2`; a differing
existing snapshot causes an error rather than silently overwriting rollback
evidence. That is separate from the older `.pristine-shell-gc` backup. Revert
restores the pre-v2 state, which may include the defective v1 patch; it does not
assert that state is safe.

## Apply / inspect / rollback caveats

No command in this tool restarts the host or terminates a live process. Adoption
by a running host remains a separate deployment step (maintenance-window restart
of `dsh web`). A file timestamp preceding host startup alone does not prove the
resolved module was loaded.

## Evidence and scope

Reference diffs for 0.4.8 / 0.4.18 are generated against official npm tarballs
with verified SHA-512, and source SHA-256 recorded in `tests/win-bash-fixtures.json`.
See [regression instructions](../../tests/README.md). The hardened 0.4.32 port
is covered offline (zero external tarballs) by `tests/shell-gc-0.4.32.test.mjs`,
including old-fails/new-passes concurrency proofs (pre-`ensure` lease, `sweepIdle`
async recheck, sticky `gcUncertain`, finite positive `DSH_WIN_BASH_IDLE_MS`),
reference-diff parity, hardlink isolation, strict `--check`, legacy upgrade,
and atomic `--revert`. These tests use simulated subprocess/clock seams; they
are not Windows E2E or a claim that any real task was interrupted. TEMP-directory
cleanup fixed upstream is distinct from shell-process reclamation and remains
untouched.
