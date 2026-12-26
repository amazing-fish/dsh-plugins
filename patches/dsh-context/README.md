# dsh-context — B12 withdrawn; retain full upstream data

**No slimming recipe is deployed, and none should be.** The earlier
`slim-headers` experiment (0.74 / 0.84.1 era, kept under
`slim-headers-0.74.0/` and `slim-headers/` as history) was withdrawn: its
complete headers/detail round trip was never implemented. The only live artifact
is a read-only **exact-baseline guard** that certifies the installed package is
the official, unmodified `dsh-context` host + client pair.

| | |
| --- | --- |
| Current guard | `patch-0.97.0.mjs` — pinned to official **dsh-context@0.97.0** (profile ships 0.97.0 on core 0.3.0-rc.4, 2026-12-26) |
| Historical guard | `patch-0.84.1.mjs` — kept because `tests/b12-withdrawal.test.mjs` imports it |
| Result on source machine | `node patches/dsh-context/patch-0.97.0.mjs --check` → exit 0, `"status":"FULL_DATA_UNPATCHED"`, `"fullDataBaseline":true` |

## What users retain, and what they do not gain

Use the official, unpatched **dsh-context host and client together**. This
retains upstream tool arrays, historical header epochs, tool search, token
views and difference calculations. It does **not** deliver the proposed
three-envelope list reduction. Larger list payloads remain an unresolved cost:
the earlier 9.9 MB → 2–3.1 MB / first-paint claims cannot be attributed to the
withdrawn recipe and are not acceptance evidence for it.

## Why the recipe was withdrawn

- `o.live` referenced an attribution object with only `ownerOf`; it was not the
  actual detail gate. Switching to `s.live` would have activated incomplete data
  removal, not fixed the design.
- The official detail path serves `contextTimeline`, not the missing complete
  headers epoch / tool segment; the client has no matching consumer.
- Both client replacement needles matched zero times on the verified official
  package, yet the old script still reported APPLIED. Marker-only checks also
  wrongly reported success.
- Bind-time wire schema selection failed when the live gate changed; replacing
  persisted Xs with the slim wire schema rejected legitimate v1 stored rows.
- Adding counts alone cannot replace arrays: difference headers contain only
  added tools, so a retained total `toolCount` would mislabel additions.

Source investigation and the real Zod reproduction are recorded in
[PR #20 review evidence](https://github.com/amazing-fish/dsh-plugins/pull/20#issuecomment-6875063282).
The earlier 0.84.1 reference notes are in `REFERENCE-DIFFS.md`.

## Safe inspection

```sh
node patches/dsh-context/patch-0.97.0.mjs --check                          # default profile lib path
node patches/dsh-context/patch-0.97.0.mjs --check --lib /absolute/path/to/dsh-context/lib
node patches/dsh-context/patch-0.84.1.mjs --check [--lib …]              # previous baseline
```

`--check` returns 0 only for the exact official bytes of `lib/index.js` +
`lib/client.js` (`BASELINE` SHA-256 pair: index.js
`eb2361a4f6aad0693a36a401e106b464fdb4d2c1fff0bbf7ee36940ba8fba88d`, client.js
`8620b892b78b5f25305349e20dd79c759bfdf207083349317c1a6c0fab44e43a`), reporting
**FULL_DATA_UNPATCHED**, never APPLIED. Missing, modified, mixed-version or
historical slim files give `BASELINE_MISMATCH` and exit 1. This is not a
universal version checker: another version needs its own pinned guard.

The guard **never writes**. Normal apply and `--revert` return nonzero without
touching files. Old `*.pristine-slim` backups are not blindly copied — their
origin may be unknown. For a modified installation, inspect differences and
restore the verified official package pair through the normal package workflow
during an appropriate maintenance window, preserving local changes first.
A passing disk check does not prove a running process loaded those files.

## Follow-up acceptance for real slimming

A separate host/client implementation must provide a complete headers detail
channel, retain v1 state, accept both wire states across gate transitions, and
prove cold/live/reconnect behaviour, old epoch selection, search, token totals,
and difference counts against the unpatched baseline. Until then retain full
data; do not treat a marker, smaller response or syntax check as compatibility.
The `slim-headers-0.74.0/`, `slim-headers/` directories and `REFERENCE-DIFFS.md`
are historical artifacts; nothing there is validated or deployed on 0.97.0.
