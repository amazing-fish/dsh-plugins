# dsh-session-format-v0-to-v1 patches

The legacy migrator is bundled inside `@deepseek-ai/dsh`
(`dsh-session-format-v0-to-v1/lib/index.js`). Only **one** local edit is still
live on 0.3.0-rc.4; the descriptor/cron compatibility part is now upstream.

| Diff | Against | Contents |
| --- | --- | --- |
| `lib.index.js@0.3.0-rc.4.patch` | @deepseek-ai/dsh-session-format-v0-to-v1@0.3.0-rc.4 (1 hunk, +2/-2) | A5 v0 summary tolerance |
| `lib.index.js@0.2.1-rc.5.patch` | @deepseek-ai/dsh-session-format-v0-to-v1@0.2.1-rc.5 | historical: A5 + A6 descriptor v2 / cron-change compatibility |
| `lib.index.js@0.2.1-rc.2.patch` | @deepseek-ai/dsh-session-format-v0-to-v1@0.2.1-rc.2 | historical, earliest form |

The migrator's `lib/index.js` was byte-identical across `dsh@0.1.7-rc.2`,
`dsh@0.2.0-rc.2` and `dsh@0.2.1-rc.2`; that no longer holds from rc.3 on (the
file is changed upstream), so re-hash and re-anchor on every new core version.

## A5 — v0 session summary compatibility

| | |
| --- | --- |
| Symptom | ~20% of legacy v0 sessions fail to load: `历史加载失败` on the session list |
| Root cause | The stock v0→v1 migrator validates plugin message sources against the released v0 schema and rejects `summary` records with a non-`notice` form, throwing on the `plugin source` check |
| Fix | Relax the check to type validation only: accept `summary` whenever it is a string, regardless of form. In 0.3.0-rc.4 the two stock branches (`if (form === "notice") stringValue(source["summary"], …)` and its `else if`) collapse to a single `if (source["summary"] !== void 0) stringValue(source["summary"], …)` with the marker comment `2026-12-02 local patch: v0 summary outside notice form is tolerated` |
| Markers | `if (source["summary"] !== void 0)`, `v0 summary outside notice form is tolerated` |
| Script | `apply-a5-summary-compat-rc4.mjs` (0.3.0-rc.4 shape; `--check` / `--revert` / `--dsh-root`, backup `.pristine-summary-rc4`). `--check` 2026-12-26: PATCHED |

## A6 — Subagent descriptor v2 + cron/change compatibility (upstreamed)

Historical only. On 0.2.1-rc.x, legacy sessions containing subagent logs (v2
descriptors) or `cron/change` events from the retired community scheduler
failed migration. The patch added `normalizeLegacySubagentDescriptorVersion`
(v2→v3) and explicit dispositions for every cron form (`create`, `suggest`,
`accept`, `delete`, `reject`, `pause`, `resume`, `dispatch`; kinds `prompt`
and `workflow`). On 0.3.0-rc.4 upstream carries `SUBAGENT_DESCRIPTOR_VERSIONS`
natively and those sessions migrate without the patch — the 0.3.0-rc.4
reference diff contains **only** the A5 hunk. Kept for the record in
`lib.index.js@0.2.1-rc.5.patch`.

Wiped on every `@deepseek-ai/dsh` upgrade; re-apply A5 from the script or the
reference diff by anchor, then `node --check`.
