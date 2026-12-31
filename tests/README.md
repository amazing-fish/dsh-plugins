# Patch regressions (Node 24)

No installed DSH profile or running process is modified. Tests execute the actual
`ShellRegistry` class from the official packages with fake subprocess/clock seams.
They do not establish Windows process teardown or production module loading.

1. Download the two official tarballs listed in `win-bash-fixtures.json`.
2. Verify each tarball's SHA-512 integrity before extraction. Extract only
   `package/lib/index.js` and `package/package.json` into `<fixture-root>/0.4.8/`
   and `<fixture-root>/0.4.18/`. Do not install packages or run lifecycle scripts.
3. Run:

```sh
WIN_BASH_FIXTURE_ROOT=/absolute/fixture-root node --test tests/*.test.mjs
```

The suite checks the exact source SHA-256 in the manifest. Missing sources fail
explicitly, not skip. The old B13 patches under `fixtures/` are regression-only:
they reproduce the active-command reclamation defect and must never be deployed.

Coverage includes old-fails/new-passes, pristine and v1 migration, CRLF, strict
check/no-op behavior, leases before `ensure`, overlapping calls, long commands,
abort/timeout/error cleanup, and identity/busy rechecks after asynchronous cleanup.
Conversation-first checks run in an in-memory filesystem and verify missing,
partial, marker-only, drifted, and fully installed states.

`tests/dsml-text-leak-guard.test.mjs` runs fully offline (no external tarballs required):
`node --test tests/dsml-text-leak-guard.test.mjs`. It verifies A18/A18b flat failure
output, strict `--check`/upgrade/`--revert`/CRLF handling, detector/sanitizer boundaries,
and compatibility regressions against existing A19/A20/A21 scripts in isolated temp dirs.

`tests/conversation-first-rc3.test.mjs` also runs fully offline (no external tarballs):
`node --test tests/conversation-first-rc3.test.mjs`. It covers the live minified
`apply-conversation-first-rc3.mjs` script (runtime behavior, strict exact-code `--check`,
binary-safe `--revert`, legacy `A17d` upgrade, CRLF, mode/symlink preservation).

`tests/shell-gc-0.4.32.test.mjs` also runs fully offline (no external tarballs):
`node --test tests/shell-gc-0.4.32.test.mjs`. It covers the live
`apply-shell-gc-0.4.32.mjs` script (old-fails/new-passes concurrency proofs for
pre-`ensure` lease, `sweepIdle` async recheck, sticky `gcUncertain`, and finite
positive `DSH_WIN_BASH_IDLE_MS`; reference-diff parity; hardlink breaking;
strict `--check`/`CONFLICT`; legacy 0.4.32 upgrade; atomic `--revert`; UTF-8/BOM/EOL
and backup safety guards).

`tests/session-activity.test.mjs` also runs fully offline (no external tarballs):
`node --test tests/session-activity.test.mjs`. It covers the hardened
`apply-session-activity.mjs` script (runtime semantics, reference-diff parity,
`A8-R1` marker-only/`stateVersion: 2`/cross-package atomicity regressions,
real `--revert`, `O_EXCL` backup hygiene, hardlink breaking, strict `--dsh-root`,
UTF-8/BOM/CRLF, symlink/mode, and `CONFLICT`/`AMBIGUOUS*` checks).
