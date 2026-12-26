# dsh-cua-windows — A22: accessibility snapshot no longer reads TextPattern

| | |
| --- | --- |
| Package | `@deepseek-ai/dsh-cua-windows@0.3.0-rc.4` (bundled inside `@deepseek-ai/dsh`), native helper under `native/bin/win-x64/` |
| Symptom | Reading a Chromium/Edge page through computer-use: `getCapabilities` may still answer, but as soon as a real web page's tree is read the native helper process crashes or is reaped — the outer layer sees `NATIVE_EXITED` / `NATIVE_CLEANUP` and `getState` / `getCapabilities` fail |
| Root cause | `Accessibility.Read(...)` in `native/entry/Accessibility.cs` enters a `TextPattern` branch for every element that reports `IsTextPatternAvailableProperty`, calling `(TextPattern)element.GetCurrentPattern(TextPattern.Pattern)` → `DocumentRange.GetText(...)` / `GetSelection()`. UIAutomationClient's `RawTextRange_GetText` can raise an uncatchable `AccessViolationException` on Chromium (Edge) text providers, terminating the helper. A native (C#/.NET) fault, not a JS/TS one |
| Fix | Delete the `if (!password && Flag(element, AutomationElement.IsTextPatternAvailableProperty)) { … }` block (19 lines) from `Accessibility.Read`, leaving a 7-line explanatory comment and the following `BoundingRectangle` read |
| Kind | **Native payload edit** — compiled from source, not a JS patch |

## Behaviour change

- Snapshot reads no longer call `TextPattern.GetText` / `TextPattern.GetSelection`.
- Page text is still read through the provider's `Name` property (UIA Text/Document nodes); values still come from `ValuePattern` / `RangeValuePattern` / `TogglePattern`; `bounds`, `controlType`, `patterns`, `expanded` etc. are unchanged. Input fields (`ValuePattern`) are unaffected.
- `AccessibilityActions.ResolveSelectText` (on-demand `selectText`) is **unchanged** and still uses TextPattern.
- Cost: rich-text document nodes that relied on TextPattern batch reads no longer get `Value` / `Selection` filled by the snapshot (use `Name` text instead).

## What is committed here

Only the source patch (`source/fix.patch`, git unified diff of
`packages/computer-use/cua-windows/native/entry/Accessibility.cs`, 2987 B), the
manifest and this README. The rebuilt binaries, pristine copies, patched source
and evidence stay machine-local in
`~/.dsh/patches/patched/dsh-cua-windows@0.3.0-rc.4-ax-nopattern/`
(`native/` 39 files ~4.7 MB, `pristine-native/` 39 files, `source/`,
`evidence/`, `README.md`, `RESULTS.md`).

`manifest.json` (15 keys) pins the package/version, upstream repo + tag
`dsh-v0.3.0-rc.4` + commit `22a53e17f6b4c38096bfa655da76c46f2f9887b3`, source
hashes (pristine `50758708…`, patched `442b5de9…`), and `applied` /
`pristine` SHA-256 maps for all 39 native files. No local absolute paths or
private hostnames are included.

## How the rebuilt payload was produced

Upstream `dsh-v0.3.0-rc.4` source + `fix.patch`, built with a locally installed
.NET SDK **10.0.405**: `dotnet publish entry/CuaWindows.csproj -c Release -r win-x64 --self-contained true`
(`-p:EnableWindowsTargeting=true -p:RestoreLockedMode=false`). Of the 39 official
payload files, 27 are hash-identical and 12 differ (`dsh-cua-windows.exe`,
`CuaProtocol.dll/.pdb`, Json.More / JsonPointer.Net / JsonSchema.Net,
`Microsoft.WindowsAPICodePack*.dll` ×6) — mostly build/SDK size differences.
**These are self-built, not officially signed, not a vendor release.** The
compile surfaced a pre-existing NU1903 advisory on the transitive
`System.Text.Json 11.0.0` (not introduced here; handle with the upstream
upgrade). Protocol/JS layers are untouched.

## Deploy / verify / rollback

```powershell
node "$env:USERPROFILE\.dsh\patches\apply-cua-ax-nopattern.mjs"            # apply; ALREADY_PATCHED if in place
node "$env:USERPROFILE\.dsh\patches\apply-cua-ax-nopattern.mjs" --check    # read-only: 39/39 match the patched hashes -> exit 0
node "$env:USERPROFILE\.dsh\patches\apply-cua-ax-nopattern.mjs" --revert   # restore official npm pristine 39 files (hash-verified)
node "$env:USERPROFILE\.dsh\patches\apply-cua-ax-nopattern.mjs" --dsh-root <dir>   # another core install, isolated drill
```

Apply pipeline: archive self-check → target package version must equal
`0.3.0-rc.4` (else exit 3) → target must currently match **all** pristine hashes
(else `DRIFT`, exit 1, nothing written) → back up the whole target directory to
`~/.dsh/backup/cua-ax-nopattern-<UTC timestamp>/` → copy 39 files (exe last) →
re-verify every hash. Idempotent (`ALREADY_PATCHED` / `ALREADY_PRISTINE`, exit 0).

`--check` on 2026-12-26: 39/39 PATCHED (executable SHA-256
`b694a50980dfe008402f6a6f8a9d3092d6f4c9d88259823389eec5152a674e19`, 796672 B;
official exe `b61f7be4…`, 808432 B). `check-patches.ps1` carries two A22 items
(exe + `CuaProtocol.dll` hashes); the full 39-file check is the script's `--check`.

**Activation**: the helper exe is replaced on disk; a live old helper process
holds a lock (`EBUSY`/`EPERM` reported with the backup path). Let the
`dsh-cua-windows` shared-server process idle out or restart DSH — no `dsh web`
node-host restart is needed for this patch alone. New sessions compute a fresh
runtimeKey and launch the new helper (after the 2026-12-21 redeploy the first
call reported one `NATIVE_CLEANUP`, then `getCapabilities` succeeded).

## Evidence and caveats

- Archive `RESULTS.md` + `evidence/selftest.txt` (isolated fixture: apply /
  idempotency / check / revert / version mismatch / drift refusal) and
  `evidence/build-publish.log.tail.txt`. Field acceptance 2026-12-21 on Edge
  (heavy internal page: 49 018-character accessibility tree read, screenshot,
  test window closed) and 2026-12-22 post-reinstall hash audit.
- Replaying on another machine needs the archived binaries or the same SDK
  build. Any `@deepseek-ai/dsh` upgrade restores pristine binaries → A22 wiped:
  run `--check` first; if upstream has not fixed snapshot TextPattern reads by
  then, port `source/fix.patch` to the new tag and rebuild, update hashes.
- Manual rollback from a half state: copy `pristine-native/` back, or restore
  from the timestamped backup.
