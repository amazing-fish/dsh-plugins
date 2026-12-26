#!/usr/bin/env node
/**
 * Count scheduled deliveries as Session activity in the sidebar list.
 *
 * Two anchored single-line edits, one file each, in the installed dsh:
 *   1. `node_modules/@deepseek-ai/dsh-session-query/lib/index.js`
 *      `applySessionListMetadata` — the list row's `lastPromptAt` (the projection
 *      that the list's `updatedAt` and order are computed from)
 *   2. `node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js`
 *      host `session/event` hook — the live `api-session/activity` signal
 *
 * History: before 2026-12-10 this script only edited the session-controller file,
 * assuming `applySessionListMetadata` lived there. It does not — the projection
 * belongs to dsh-session-query — so hunk 1 always reported ANCHOR MISS and the
 * sidebar never changed; the 2026-12-02 marker rewrite of hunk 2 also silently
 * dropped the ` (api-session/activity)` suffix, which made check-patches.ps1's
 * A8a test pass against a marker it no longer wrote. Both are fixed here.
 *
 * Every hunk knows four shapes:
 *   pristine — upstream line, no marker
 *   half     — a marker from an earlier run is already in front of a line that is
 *              still upstream's (suffix and/or parentheses drifted), fix the marker
 *   recipe   — no marker, but the patched predicate is already there and the script
 *              never wrote it: someone else's edit or a version-drift port; treated
 *              as patched (only the missing marker/comment is added), never reverted
 *   patched  — marker + patched line
 * The marker suffix is accepted in both spellings (`(label)` and bare) and is
 * always normalised back to `(label)`.
 *
 * stateVersion: the projection's `stateVersion` is bumped 1 → 2 so cached rows
 * (written by the unpatched fold) no longer apply: every Session re-folds from
 * its own log on the next read, which heals history produced before the patch —
 * including fold-skipped schedule deliveries that were frozen beyond the cache's
 * re-fold window. The original design deliberately did NOT bump (to avoid the
 * re-fold cost); that trade-off is inverted here because the skipped occurrence
 * is older than the window that would otherwise rescue it.
 *
 * Usage:
 *   node apply-session-activity.mjs                     # auto-detect the dsh install
 *   node apply-session-activity.mjs --dsh-root <dir>    # explicit @deepseek-ai/dsh directory
 *   node apply-session-activity.mjs --check             # report per-hunk state, exit 1 unless patched
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';

const MARK = '2026-10-26 local patch: schedule/goal counts as activity';
/** Marker spellings this script has written over its lifetime (2026-12-02 dropped the suffix). */
const MARKERS = ['2026-12-12 local patch: schedule/goal counts as activity', MARK];
const QUERY_REL = 'node_modules/@deepseek-ai/dsh-session-query/lib/index.js';
const CONTROL_REL = 'node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js';

const TARGETS = [
  {
    rel: QUERY_REL,
    hunks: [
      {
        label: 'lastPromptAt',
        oldLine: '\tconst lastPromptAt = event.type === "user/message" && event.data.source.kind === "user" ? event.time : state.lastPromptAt;',
        lineForms: [
          '\tconst lastPromptAt = event.type === "user/message" && (event.data.source.kind === "user" || event.data.source.kind === "schedule") ? event.time : state.lastPromptAt;',
          '\tconst lastPromptAt = event.type === "user/message" && (event.data.source.kind === "user" || event.data.source.kind === "schedule" || event.data.source.kind === "goal") ? event.time : state.lastPromptAt;',
        ],
        newLine: '\tconst lastPromptAt = event.type === "user/message" && (event.data.source.kind === "user" || event.data.source.kind === "schedule" || event.data.source.kind === "goal") ? event.time : state.lastPromptAt;',
      },
      {
        label: 'stateVersion',
        lineForms: [
          '\tstateVersion: 2\n};\n//#endregion\n//#region lib/types/observation.js',
          '\tstateVersion: 3\n};\n//#endregion\n//#region lib/types/observation.js',
        ],
        oldLine: '\tstateVersion: 1\n};\n//#endregion\n//#region lib/types/observation.js',
        newLine: '\tstateVersion: 3\n};\n//#endregion\n//#region lib/types/observation.js',
      },
    ],
  },
  {
    rel: CONTROL_REL,
    hunks: [
      {
        label: 'api-session/activity',
        // the 2026-12-02 rewrite wrote the un-parenthesised predicate
        lineForms: [
          '\t\t\t\tif (event.type !== "user/message" || event.data.source.kind !== "user" && event.data.source.kind !== "schedule") return;',
          '\t\t\t\tif (event.type !== "user/message" || (event.data.source.kind !== "user" && event.data.source.kind !== "schedule")) return;',
          '\t\t\t\tif (event.type !== "user/message" || (event.data.source.kind !== "user" && event.data.source.kind !== "schedule" && event.data.source.kind !== "goal")) return;',
        ],
        oldLine: '\t\t\t\tif (event.type !== "user/message" || event.data.source.kind !== "user") return;',
        newLine: '\t\t\t\tif (event.type !== "user/message" || (event.data.source.kind !== "user" && event.data.source.kind !== "schedule" && event.data.source.kind !== "goal")) return;',
      },
    ],
  },
];

function decorate(target) {
  return {
    ...target,
    hunks: target.hunks.map((hunk) => {
      const indent = hunk.newLine.match(/^[\t ]*/)[0];
      const [head, ...tail] = hunk.newLine.split('\n');
      const comments = MARKERS.map((mark) => [
        `${indent}/* ${mark} (${hunk.label}) */`,
        `${indent}/* ${mark} */`,
      ]);
      const forms = hunk.lineForms ?? [head];
      const covered = [head, ...forms];
      // every marker spelling in front of every line shape this script has known:
      // exhaustiveness is what lets a settled file be told apart from a foreign edit
      const letters = new Map();
      for (const comment of comments.flat()) letters.set(comment, []);
      for (const line of forms) {
        for (const comment of comments.flat()) {
          letters.get(comment).push([comment, line, ...tail].join('\n'));
        }
      }
      const block = [comments[0][0], head, ...tail].join('\n');
      return {
        ...hunk,
        comment: comments[0][0],
        comments: comments.flat(),
        block,
        covered,
        // marker from an earlier run in front of a line this script never wrote
        bare: comments.flat().flatMap((comment) => letters.get(comment)
          .filter((text) => text !== block)
          .map((text) => ({ comment, text }))),
      };
    }),
  };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

function roots() {
  const out = [];
  if (arg('--dsh-root')) out.push(arg('--dsh-root'));
  if (process.env.DSH_ROOT) out.push(process.env.DSH_ROOT);
  try {
    const root = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (root) out.push(path.join(root, '@deepseek-ai', 'dsh'));
  } catch { /* npm not on PATH */ }
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh'));
  out.push('/usr/local/lib/node_modules/@deepseek-ai/dsh');
  return out;
}

function classify(src, hunk) {
  if (src.includes(hunk.block)) return { state: 'patched' };
  if (hunk.comments.some((comment) => src.includes(comment))) return { state: 'recipe' };
  if (src.includes(hunk.oldLine)) return { state: 'pristine', next: src.replace(hunk.oldLine, hunk.block) };
  const half = hunk.bare.find(({ text }) => src.includes(text));
  if (half !== undefined) {
    const rel = half.text.slice(half.comment.length + 1); // text without its own marker
    return { state: 'half', next: src.replace(half.text, [hunk.comment, rel].join('\n')) };
  }
  if (hunk.covered.some((line) => src.includes(line))) {
    // patched predicate without a marker: foreign edit or manual port — accept, do not revert
    return { state: 'recipe' };
  }
  return { state: 'miss' };
}

const checkOnly = process.argv.includes('--check');
const resolved = [];
for (const target of TARGETS) {
  const file = roots().map((root) => path.join(root, target.rel)).find((p) => existsSync(p));
  if (!file) {
    console.error(`Cannot locate ${target.rel}; pass --dsh-root with the @deepseek-ai/dsh dir`);
    process.exit(2);
  }
  resolved.push({ ...decorate(target), file });
}

const plan = resolved.map((target) => {
  const original = readFileSync(target.file, 'utf8');
  let next = original;
  const states = [];
  for (const hunk of target.hunks) {
    const step = classify(next, hunk);
    states.push({ label: hunk.label, state: step.state });
    if (step.next !== undefined) next = step.next;
  }
  return { target, original, next, states };
});

for (const { target, states } of plan) {
  console.log(`target: ${target.file}`);
  for (const { label, state } of states) console.log(`  ${label}: ${state}`);
}

const settled = new Set(['patched', 'recipe']);

if (checkOnly) {
  const ok = plan.every(({ states }) => states.every(({ state }) => settled.has(state)));
  console.log(ok ? 'PATCHED' : 'WIPED');
  process.exit(ok ? 0 : 1);
}

const missing = plan.flatMap(({ target, states }) => states.filter((s) => s.state === 'miss').map((s) => `${target.rel}:${s.label}`));
if (missing.length > 0) {
  console.error(`ANCHOR MISS (${missing.join(', ')}) — upstream shape changed; port manually. Nothing written.`);
  process.exit(3);
}

for (const { target, original, next, states } of plan) {
  if (next === original) {
    const how = states.every(({ state }) => state === 'patched') ? 'already patched' : 'accepted existing recipe';
    console.log(`${how}: ${target.rel}`);
    continue;
  }
  writeFileSync(target.file, next);
  console.log(`patched: ${target.rel} — restart \`dsh web\` for the host half to load it`);
}
