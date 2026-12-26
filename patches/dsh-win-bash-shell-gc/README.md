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
serial queue). The port lives in **`apply-shell-gc-0.4.32.mjs`** (the old
script refuses this shape). Reference diff `shell-gc@0.4.32.patch`: 4 hunks,
+55/-1, marker `B13 active-run lease v2`.

What it does in the 0.4.32 source:

- shell records gain `lastUsedAt: Date.now()` and `activeRuns: 0`;
- `ensure(owner, …)` starts with `await this.sweepIdle(owner);` — idle and
  exited shells are reclaimed on demand, skipping the caller's own shell;
- new `async sweepIdle(keep)`: scans the pool for shells with
  `activeRuns === 0` and no activity beyond `idleMs` (env
  `DSH_WIN_BASH_IDLE_MS`, default 1800000 ms), collects the victims first, then
  terminates each with reason `'idle reclamation'`;
- inside `runSerialized`: after `ensure`, increments
  `shell.activeRuns = (typeof shell.activeRuns === "number" ? shell.activeRuns : 0) + 1`
  and wraps the rest in `try { … } finally { shell.activeRuns -= 1; }`;
- on completion it rechecks identity and active leases after every asynchronous
  termination and only then refreshes `shell.lastUsedAt`.

The 0.4.32 variant has no `gcUncertain` bookkeeping (simpler than the
historical Map-based lease); the active-run lease and termination recheck are
the load-bearing parts.

```powershell
node apply-shell-gc-0.4.32.mjs --check     # read-only; MARK + both VMARKs present -> ALL PATCHED
node apply-shell-gc-0.4.32.mjs             # apply (default %USERPROFILE%\.dsh\profiles\web\node_modules\@linxin666\dsh-win-bash\lib\index.js)
node apply-shell-gc-0.4.32.mjs --revert    # restore from the script's backup
```

Unlike the historical script this one has no `--target` option and no module
exports: the target is the default global profile path, the pristine copy is
written next to it as `index.js.pristine-shell-gc`. `--check` on the source
machine (2026-12-26, win-bash 0.4.32, core 0.3.0-rc.4): ALL PATCHED (v2).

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
by a running host remains a separate deployment step. A file timestamp preceding
host startup alone does not prove the resolved module was loaded.

## Evidence and scope

Reference diffs are generated against official npm 0.4.8 / 0.4.18 tarballs with
verified SHA-512, and source SHA-256 recorded in `tests/win-bash-fixtures.json`.
See [regression instructions](../../tests/README.md). These tests use real class
code with simulated process/clock seams; they are not Windows E2E or a claim that
any real task was interrupted. TEMP-directory cleanup fixed upstream is distinct
from shell-process reclamation and remains untouched. The 0.4.32 port has no
separate simulated suite in this repo; its evidence is the anchored
`--check` against the installed 0.4.32 `lib/index.js` plus the reference diff.
