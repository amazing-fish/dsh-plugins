# DSH Plugins

> **Patches mirror synced 2026-12-26** — unarchived; the patches here remain
> load-bearing. The authoritative, always-current copy is still `~/.dsh/patches`
> on the source machine (`PATCHES.md` is the index, `check-patches.ps1` the
> verifier); this repository carries sanitized reference diffs, replay scripts and
> upgrade-companion docs. Historical machine report at the last sync:
> `check-patches.ps1` **47/47 OK** on core `0.3.0-rc.4` — that is not a
> repository verification run. Re-verify on your own installation before relying
> on any patch. Patch records and follow-ups are tracked in this repo's
> [issues](https://github.com/amazing-fish/dsh-plugins/issues).
>
> - **Plugins** — `skill-fuzzy-match` stays retired (DSH core ≥ 0.2.0 ships
>   native `rankByName`; removed from this tree, survives in git history).
>   Active plugin development lives in its own repos — e.g.
>   [`amazing-fish/dsh-piano-nav`](https://github.com/amazing-fish/dsh-piano-nav),
>   [`amazing-fish/dsh-sysnotify`](https://github.com/amazing-fish/dsh-sysnotify).

A historical collection of plugins and UI extensions for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), plus reference diffs for environment patches.

## Plugins (as of archival)

| Plugin | Description | Status |
| --- | --- | --- |
| [Memo](./plugins/memo) | Persistent, draggable four-zone memo window with light/dark theme support | Historical |
| ~~Skill Fuzzy Match~~ | Made the `/` slash menu match skills by subsequence instead of name prefix | **Removed 2026-10-26** — obsolete since DSH 0.2.0 (native `rankByName`) |

## Patches

[`patches/`](./patches) holds reference diffs for environment patches applied
directly to installed packages (DSH core, the Mnemon memory stack, the
Hindsight daemon, FlashRank) — too small for plugins, too easy to lose on
reinstall. See the [patches index](./patches/README.md) for the full list,
version anchors, and wipe/re-apply rules, and
[UPGRADE-COMPAT](./patches/UPGRADE-COMPAT.md) for per-patch upgrade exposure.

The mirror is back-filled from the source machine on each sync, with sensitive
values removed: gateway hostnames in the opencode-camo patches are placeholders
you must substitute, and machine-local absolute paths, credentials and binary
archives are never committed. A snapshot can lag between syncs; the version
anchors in `patches/README.md` state where it currently stands.

## Installing a plugin (npm / GitHub Packages)

Historical instructions, retained for reference. Configure the `@amazing-fish`
scope, then install with your package manager:

```ini
# ~/.npmrc
@amazing-fish:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then add a plugin row to your DSH profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: <plugin-id>
      name: '@amazing-fish/<plugin-package>'
```

Restart DSH (or reload the profile) to mount it.

## Repository layout

Each plugin lived under `plugins/<name>` and could contain separate Host and
Client Cordis packages. Plugins also published to npm carried a `package.json`
with `publishConfig.registry=https://npm.pkg.github.com`.

`patches/<name>/` holds one patch family: version-anchored reference diffs
(`*.patch`), optional idempotent replay scripts (`apply-*.mjs`), and a README.

## Compatibility

The archived plugin sources targeted the DeepSeek Harness workspace APIs used by
`0.1.0-rc.5`. DSH plugin APIs have moved on since; treat everything under
`plugins/` as historical. The patch docs are anchored to the package versions
named in each README.

## License

MIT
