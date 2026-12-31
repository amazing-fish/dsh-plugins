import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  BACKUP_SUFFIX,
  CONTROL_REL,
  QUERY_REL,
  TARGETS,
  inspectFile,
  patchFile,
} from '../patches/dsh-api-session-controller/apply-session-activity.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'patches/dsh-api-session-controller/apply-session-activity.mjs');
const QUERY_PATCH = path.join(REPO_ROOT, 'patches/dsh-api-session-controller/session-list-metadata@0.3.0-rc.4.patch');
const CONTROL_PATCH = path.join(REPO_ROOT, 'patches/dsh-api-session-controller/session-activity@0.3.0-rc.4.patch');

const [QUERY_TARGET, CONTROL_TARGET] = TARGETS;

function makePristineQueryFixture() {
  return [
    '/** Advance blankness and human-prompt recency without retaining history. */',
    'function applySessionListMetadata(state, event) {',
    '\tconst blank = state.blank && event.type !== "turn/start";',
    '\tconst lastPromptAt = event.type === "user/message" && event.data.source.kind === "user" ? event.time : state.lastPromptAt;',
    '\treturn blank === state.blank && lastPromptAt === state.lastPromptAt ? state : {',
    '\t\tblank,',
    '\t\tlastPromptAt',
    '\t};',
    '}',
    'const sessionListMetadataProjection = {',
    '\twire: {',
    '\t\tviewSchema: sessionListMetadataSchema,',
    '\t\tview: (state) => state',
    '\t},',
    '\tstateVersion: 1',
    '};',
    '//#endregion',
    '//#region lib/types/observation.js',
    '',
  ].join('\n');
}

function makePristineControlFixture() {
  return [
    'function registerSessionController(ctx, errorChain) {',
    '\t\t\tcase "user/message": return !state.admitted && event.surfaceOp === "append" && (event.data.source.kind === "user" && event.data.content.length > 0 || event.data.source.kind === "retry" && event.data.content.length === 0) ? {',
    '\t\t\t\t...state,',
    '\t\t\t\tadmitted: true',
    '\t\t\t} : state;',
    '\t\t\t\tctx.emit("api-session/error", agent.id, errorChain(error));',
    '\t\t\t});',
    '\t\t\tctx.on("session/event", (session, event) => {',
    '\t\t\t\tif (event.type !== "user/message" || event.data.source.kind !== "user") return;',
    '\t\t\t\tctx.emit("api-session/activity", session.id, event.time);',
    '\t\t\t});',
    '\t\t}',
    '',
  ].join('\n');
}

function applyUnified(source, patch, hunkFilter = () => true) {
  let out = source;
  let offset = 0;
  const headerRe = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@.*$/;
  const lines = patch.split('\n');
  let i = 0;
  while (i < lines.length && (lines[i].startsWith('--- ') || lines[i].startsWith('+++ '))) i++;
  let hunks = 0;
  while (i < lines.length) {
    if (lines[i] === '' && i === lines.length - 1) break;
    const match = headerRe.exec(lines[i]);
    assert.ok(match, `invalid hunk header at line ${i + 1}: ${lines[i]}`);
    const oldStart = Number(match[1]);
    const oldCount = Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = Number(match[4]);
    assert.equal(newStart, oldStart + offset, `hunk ${hunks + 1} cumulative newStart mismatch`);
    i++;
    const beforeLines = [];
    const afterLines = [];
    while (i < lines.length && !lines[i].startsWith('@@ ')) {
      if (lines[i] === '' && i === lines.length - 1) break;
      const line = lines[i];
      assert.match(line, /^[ +\-]/, `unexpected unprefixed diff line ${i + 1}: ${line}`);
      if (line[0] !== '+') beforeLines.push(line.slice(1));
      if (line[0] !== '-') afterLines.push(line.slice(1));
      i++;
    }
    assert.equal(beforeLines.length, oldCount, `hunk ${hunks + 1} oldCount mismatch`);
    assert.equal(afterLines.length, newCount, `hunk ${hunks + 1} newCount mismatch`);
    offset += newCount - oldCount;
    if (hunkFilter(hunks)) {
      const before = beforeLines.join('\n') + '\n';
      const after = afterLines.join('\n') + '\n';
      assert.equal(out.split(before).length - 1, 1, `reference diff hunk ${hunks + 1} anchor`);
      out = out.replace(before, () => after);
    }
    hunks++;
  }
  assert.ok(hunks > 0, 'patch must contain at least one hunk');
  return out;
}

function setupIsolatedEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a8-'));
  const dshRoot = path.join(tmp, 'npm-global/node_modules/@deepseek-ai/dsh');
  const queryPath = path.join(dshRoot, QUERY_REL);
  const controlPath = path.join(dshRoot, CONTROL_REL);
  fs.mkdirSync(path.dirname(queryPath), { recursive: true });
  fs.mkdirSync(path.dirname(controlPath), { recursive: true });
  return {
    tmp,
    dshRoot,
    queryPath,
    controlPath,
    queryBak: queryPath + BACKUP_SUFFIX,
    controlBak: controlPath + BACKUP_SUFFIX,
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, DSH_ROOT: '' },
    cleanup: () => {
      try {
        fs.chmodSync(path.dirname(controlPath), 0o755);
      } catch {
        // ignore
      }
      try {
        fs.chmodSync(controlPath, 0o644);
      } catch {
        // ignore
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function runScript(args = [], env = process.env, script = SCRIPT) {
  return spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
}

test('runtime semantics: user/schedule/goal update lastPromptAt, stateVersion 3, and emit api-session/activity', () => {
  const qPristine = makePristineQueryFixture();
  const qPatched = patchFile(qPristine, QUERY_TARGET);
  assert.equal(qPatched.status, 'applied');

  for (const [src, expectedVer, expectedSchedule, expectedGoal] of [
    [qPristine, 1, 10, 10],
    [qPatched.output, 3, 200, 300],
  ]) {
    const ctx = { sessionListMetadataSchema: {} };
    vm.runInNewContext(`${src}\nthis.fn=applySessionListMetadata;this.proj=sessionListMetadataProjection;`, ctx);
    assert.equal(ctx.proj.stateVersion, expectedVer);
    const base = { blank: true, lastPromptAt: 10 };
    assert.equal(ctx.fn(base, { type: 'user/message', time: 100, data: { source: { kind: 'user' } } }).lastPromptAt, 100);
    assert.equal(ctx.fn(base, { type: 'user/message', time: 200, data: { source: { kind: 'schedule' } } }).lastPromptAt, expectedSchedule);
    assert.equal(ctx.fn(base, { type: 'user/message', time: 300, data: { source: { kind: 'goal' } } }).lastPromptAt, expectedGoal);
    assert.equal(ctx.fn(base, { type: 'user/message', time: 400, data: { source: { kind: 'retry' } } }).lastPromptAt, 10);
  }

  const cPristine = makePristineControlFixture();
  const cPatched = patchFile(cPristine, CONTROL_TARGET);
  assert.equal(cPatched.status, 'applied');
  // continuation.ts / admitted hunk must remain untouched
  assert.equal(
    cPatched.output.includes('event.data.source.kind === "schedule" && event.data.content.length > 0'),
    false,
  );

  for (const [src, expectedTimes] of [
    [cPristine, [100]],
    [cPatched.output, [100, 200, 300]],
  ]) {
    const snippet = src.slice(src.indexOf('ctx.on("session/event"'), src.lastIndexOf('\t\t}'));
    const emitted = [];
    let handler;
    const ctx = {
      on: (_ev, fn) => {
        handler = fn;
      },
      emit: (ev, id, time) => emitted.push({ ev, id, time }),
    };
    vm.runInNewContext(snippet, { ctx });
    handler({ id: 's1' }, { type: 'user/message', time: 100, data: { source: { kind: 'user' } } });
    handler({ id: 's1' }, { type: 'user/message', time: 200, data: { source: { kind: 'schedule' } } });
    handler({ id: 's1' }, { type: 'user/message', time: 300, data: { source: { kind: 'goal' } } });
    handler({ id: 's1' }, { type: 'user/message', time: 400, data: { source: { kind: 'retry' } } });
    handler({ id: 's1' }, { type: 'turn/start', time: 500, data: { source: { kind: 'user' } } });
    assert.deepEqual(emitted.map((e) => e.time), expectedTimes);
  }
});

test('reference diff parity: session-list-metadata and session-activity hunk 2 match patchFile byte-for-byte', () => {
  const qPristine = makePristineQueryFixture();
  const qPatch = fs.readFileSync(QUERY_PATCH, 'utf8');
  assert.equal(applyUnified(qPristine, qPatch), patchFile(qPristine, QUERY_TARGET).output);

  // Also verify git apply --check -p1 on line-numbered temp fixture for session-list-metadata patch
  const qHunks = qPatch.split(/^@@.*@@.*$/m).slice(1).map((h) =>
    h.split('\n').filter((l) => /^[ \-]/.test(l)).map((l) => l.slice(1)),
  );
  const qLines = new Array(360).fill('// pad');
  const qStarts = [330, 349];
  for (let idx = 0; idx < qStarts.length; idx++) {
    for (let j = 0; j < qHunks[idx].length; j++) {
      qLines[qStarts[idx] - 1 + j] = qHunks[idx][j];
    }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a8-gitapply-'));
  try {
    const filePath = path.join(tmpDir, '@deepseek-ai/dsh-session-query/lib/index.js');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, qLines.join('\n') + '\n', 'utf8');
    const check = spawnSync('git', ['apply', '--check', '-p1', QUERY_PATCH], { cwd: tmpDir, encoding: 'utf8' });
    assert.equal(check.status, 0, `git apply --check failed: ${check.stderr}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // session-activity@0.3.0-rc.4.patch hunk 2 (index 1) must match patchFile output; hunk 1 (admitted) is excluded
  const cPristine = makePristineControlFixture();
  const cPatch = fs.readFileSync(CONTROL_PATCH, 'utf8');
  assert.equal(applyUnified(cPristine, cPatch, (idx) => idx === 1), patchFile(cPristine, CONTROL_TARGET).output);
});

test('A8-R1 regressions: marker-only fake green, stateVersion 2, schedule-only, and cross-package atomicity', () => {
  const iso = setupIsolatedEnv();
  try {
    // 1) Tab-indented marker-only fake green must fail --check (1) and refuse apply (2)
    const markerQ = [
      '\t/* 2026-12-12 local patch: schedule/goal counts as activity (lastPromptAt) */',
      '\t/* 2026-12-12 local patch: schedule/goal counts as activity (stateVersion) */',
      '',
    ].join('\n');
    const markerC = '\t\t\t\t/* 2026-12-12 local patch: schedule/goal counts as activity (api-session/activity) */\n';
    fs.writeFileSync(iso.queryPath, markerQ, 'utf8');
    fs.writeFileSync(iso.controlPath, markerC, 'utf8');
    const chkM = runScript(['--check', '--dsh-root', iso.dshRoot], iso.env);
    assert.equal(chkM.status, 1);
    assert.equal((chkM.stdout.match(/MARKER_ONLY/g) ?? []).length, 3);
    const appM = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(appM.status, 2);
    assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), markerQ);
    assert.equal(fs.readFileSync(iso.controlPath, 'utf8'), markerC);

    // 2) stateVersion: 2 and schedule-only predicates must NOT report PATCHED; they report LEGACY and upgrade cleanly
    const legacyQ = makePristineQueryFixture()
      .replace(
        '\tconst lastPromptAt = event.type === "user/message" && event.data.source.kind === "user" ? event.time : state.lastPromptAt;',
        '\t/* 2026-10-26 local patch: schedule/goal counts as activity */\n\tconst lastPromptAt = event.type === "user/message" && (event.data.source.kind === "user" || event.data.source.kind === "schedule") ? event.time : state.lastPromptAt;',
      )
      .replace(
        '\tstateVersion: 1',
        '\t/* 2026-10-26 local patch: schedule/goal counts as activity (stateVersion) */\n\tstateVersion: 2',
      );
    const legacyC = makePristineControlFixture().replace(
      '\t\t\t\tif (event.type !== "user/message" || event.data.source.kind !== "user") return;',
      '\t\t\t\t/* 2026-12-12 local patch: schedule/goal counts as activity */\n\t\t\t\tif (event.type !== "user/message" || event.data.source.kind !== "user" && event.data.source.kind !== "schedule") return;',
    );
    fs.writeFileSync(iso.queryPath, legacyQ, 'utf8');
    fs.writeFileSync(iso.controlPath, legacyC, 'utf8');
    const chkL = runScript(['--check', '--dsh-root', iso.dshRoot], iso.env);
    assert.equal(chkL.status, 1);
    assert.equal((chkL.stdout.match(/LEGACY/g) ?? []).length, 3);

    const upL = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(upL.status, 0, upL.stderr);
    assert.match(upL.stdout, /UPGRADED/);
    assert.match(upL.stderr, /skipping backup creation/);
    assert.equal(fs.existsSync(iso.queryBak), false);
    assert.equal(fs.existsSync(iso.controlBak), false);
    assert.equal(runScript(['--check', '--dsh-root', iso.dshRoot], iso.env).status, 0);

    // 3) Cross-package atomicity: read-only controller file (0444) leaves session-query untouched
    const qPristine = makePristineQueryFixture();
    const cPristine = makePristineControlFixture();
    fs.writeFileSync(iso.queryPath, qPristine, 'utf8');
    fs.writeFileSync(iso.controlPath, cPristine, 'utf8');
    fs.chmodSync(iso.controlPath, 0o444);
    const roFile = runScript(['--dsh-root', iso.dshRoot], iso.env);
    if (process.getuid && process.getuid() !== 0) {
      assert.equal(roFile.status, 1);
      assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), qPristine);
      assert.equal(fs.existsSync(iso.queryBak), false);
      assert.equal(fs.existsSync(iso.controlBak), false);
      assert.deepEqual(fs.readdirSync(path.dirname(iso.queryPath)).filter((f) => f.includes('.tmp.')), []);
    }
    fs.chmodSync(iso.controlPath, 0o644);

    // 4) Cross-package atomicity: read-only controller dir (0555) leaves session-query untouched
    fs.chmodSync(path.dirname(iso.controlPath), 0o555);
    const roDir = runScript(['--dsh-root', iso.dshRoot], iso.env);
    if (process.getuid && process.getuid() !== 0) {
      assert.equal(roDir.status, 1);
      assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), qPristine);
      assert.equal(fs.existsSync(iso.queryBak), false);
      assert.equal(fs.existsSync(iso.controlBak), false);
    }
    fs.chmodSync(path.dirname(iso.controlPath), 0o755);

    // 5) Cross-package drift: query PENDING + controller MISSING aborts before writing query
    fs.writeFileSync(iso.controlPath, '// drifted controller\n', 'utf8');
    const drift = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(drift.status, 2);
    assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), qPristine);
    assert.equal(fs.existsSync(iso.queryBak), false);
  } finally {
    iso.cleanup();
  }
});

test('full CLI lifecycle: no-backup/single-backup revert refused, apply -> check -> reapply -> revert -> check', () => {
  const iso = setupIsolatedEnv();
  try {
    const qPristine = makePristineQueryFixture();
    const cPristine = makePristineControlFixture();
    fs.writeFileSync(iso.queryPath, qPristine, 'utf8');
    fs.writeFileSync(iso.controlPath, cPristine, 'utf8');

    // No-backup revert refused
    assert.equal(runScript(['--revert', '--dsh-root', iso.dshRoot], iso.env).status, 1);
    assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), qPristine);
    assert.equal(fs.readFileSync(iso.controlPath, 'utf8'), cPristine);

    // Single-backup revert (only query backup exists) refused for BOTH files
    fs.writeFileSync(iso.queryBak, '/* OLD_BAK */\n', 'utf8');
    assert.equal(runScript(['--revert', '--dsh-root', iso.dshRoot], iso.env).status, 1);
    assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), qPristine);
    assert.equal(fs.readFileSync(iso.controlPath, 'utf8'), cPristine);
    fs.rmSync(iso.queryBak);

    // Check reports 3 PENDING
    const chk0 = runScript(['--check', '--dsh-root', iso.dshRoot], iso.env);
    assert.equal(chk0.status, 1);
    assert.equal((chk0.stdout.match(/PENDING/g) ?? []).length, 3);

    // Fresh apply writes both files and creates both backups
    const app1 = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(app1.status, 0, app1.stderr);
    const qPatched = fs.readFileSync(iso.queryPath, 'utf8');
    const cPatched = fs.readFileSync(iso.controlPath, 'utf8');
    assert.equal(fs.readFileSync(iso.queryBak, 'utf8'), qPristine);
    assert.equal(fs.readFileSync(iso.controlBak, 'utf8'), cPristine);

    // Check passes 3/3
    const chk1 = runScript(['--check', '--dsh-root', iso.dshRoot], iso.env);
    assert.equal(chk1.status, 0, chk1.stdout);
    assert.match(chk1.stdout, /ALL PATCHED \(3\/3\)/);

    // Reapply is strict idempotent no-op
    const app2 = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(app2.status, 0, app2.stderr);
    assert.match(app2.stdout, /ALREADY_PATCHED \(3\/3\)/);
    assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), qPatched);
    assert.equal(fs.readFileSync(iso.controlPath, 'utf8'), cPatched);

    // Auto-detection via DSH_ROOT finds both targets under same root
    const autoChk = runScript(['--check'], { ...iso.env, DSH_ROOT: iso.dshRoot });
    assert.equal(autoChk.status, 0, autoChk.stdout);

    // Revert restores exact bytes of both files
    const rev = runScript(['--revert', '--dsh-root', iso.dshRoot], iso.env);
    assert.equal(rev.status, 0, rev.stderr);
    assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), qPristine);
    assert.equal(fs.readFileSync(iso.controlPath, 'utf8'), cPristine);
    assert.equal(runScript(['--check', '--dsh-root', iso.dshRoot], iso.env).status, 1);

    // Zero stray temp files
    assert.deepEqual(fs.readdirSync(path.dirname(iso.queryPath)).filter((f) => f.includes('.tmp.')), []);
    assert.deepEqual(fs.readdirSync(path.dirname(iso.controlPath)).filter((f) => f.includes('.tmp.')), []);
  } finally {
    iso.cleanup();
  }
});

test('partial repair, un-marked legacy upgrade, backup preservation, and cross-hunk marker isolation', () => {
  const iso = setupIsolatedEnv();
  try {
    const qPristine = makePristineQueryFixture();
    const cPristine = makePristineControlFixture();
    const qFull = patchFile(qPristine, QUERY_TARGET).output;
    const cFull = patchFile(cPristine, CONTROL_TARGET).output;

    // Cross-hunk marker isolation: valid lastPromptAt + missing stateVersion reports MISSING (not MARKER_ONLY)
    const missingVer = qFull.replace(QUERY_TARGET.hunks[1].to, '// drifted stateVersion');
    const insIso = inspectFile(missingVer, QUERY_TARGET);
    assert.equal(insIso.results[0].state, 'PATCHED');
    assert.equal(insIso.results[1].state, 'MISSING');

    // Partial 1/2 PATCHED + 1/2 PENDING in query repairs without creating backup
    const partialQ = qFull.replace(QUERY_TARGET.hunks[1].to, () => QUERY_TARGET.hunks[1].from);
    fs.writeFileSync(iso.queryPath, partialQ, 'utf8');
    fs.writeFileSync(iso.controlPath, cFull, 'utf8');
    const rep = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(rep.status, 0, rep.stderr);
    assert.match(rep.stdout, /REPAIRED/);
    assert.match(rep.stderr, /skipping backup creation/);
    assert.equal(fs.existsSync(iso.queryBak), false);
    assert.equal(runScript(['--check', '--dsh-root', iso.dshRoot], iso.env).status, 0);

    // Un-marked goal predicate with existing backup upgrades cleanly and preserves backup
    const sentinel = '/* ORIGINAL_A8_BACKUP */\n';
    const bareQ = qPristine
      .replace(QUERY_TARGET.hunks[0].from, () => QUERY_TARGET.hunks[0].to.split('\n')[1])
      .replace('\tstateVersion: 1', '\tstateVersion: 3');
    fs.writeFileSync(iso.queryPath, bareQ, 'utf8');
    fs.writeFileSync(iso.queryBak, sentinel, 'utf8');
    const chkBare = runScript(['--check', '--dsh-root', iso.dshRoot], iso.env);
    assert.equal(chkBare.status, 1);
    assert.equal((chkBare.stdout.match(/LEGACY/g) ?? []).length, 2);
    const upBare = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(upBare.status, 0, upBare.stderr);
    assert.equal(fs.readFileSync(iso.queryBak, 'utf8'), sentinel);
    assert.equal(runScript(['--check', '--dsh-root', iso.dshRoot], iso.env).status, 0);

    // Pristine apply with differing existing backup warns and preserves backup
    fs.writeFileSync(iso.queryPath, qPristine, 'utf8');
    fs.writeFileSync(iso.controlPath, cPristine, 'utf8');
    fs.writeFileSync(iso.controlBak, sentinel, 'utf8');
    const warnApp = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(warnApp.status, 0, warnApp.stderr);
    assert.match(warnApp.stderr, /existing backup differs/);
    assert.equal(fs.readFileSync(iso.queryBak, 'utf8'), sentinel);
    assert.equal(fs.readFileSync(iso.controlBak, 'utf8'), sentinel);
  } finally {
    iso.cleanup();
  }
});

test('hardlink isolation, CONFLICT/AMBIGUOUS*, CLI guards, UTF-8/BOM/EOL, symlink/mode, and backup validation', () => {
  const iso = setupIsolatedEnv();
  try {
    const qPristine = makePristineQueryFixture();
    const cPristine = makePristineControlFixture();
    const qFull = patchFile(qPristine, QUERY_TARGET).output;

    // Hardlink isolation on apply and --revert
    const qStore = path.join(iso.tmp, 'store-query.js');
    fs.writeFileSync(iso.queryPath, qPristine, 'utf8');
    fs.writeFileSync(iso.controlPath, cPristine, 'utf8');
    fs.linkSync(iso.queryPath, qStore);
    assert.equal(fs.statSync(iso.queryPath).nlink, 2);
    const appH = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(appH.status, 0, appH.stderr);
    assert.match(appH.stdout, /hard links; atomic rename broke the link/);
    assert.equal(fs.statSync(iso.queryPath).nlink, 1);
    assert.equal(fs.readFileSync(qStore, 'utf8'), qPristine);

    const qStorePatched = path.join(iso.tmp, 'store-query-patched.js');
    const qPatchedText = fs.readFileSync(iso.queryPath, 'utf8');
    fs.linkSync(iso.queryPath, qStorePatched);
    const revH = runScript(['--revert', '--dsh-root', iso.dshRoot], iso.env);
    assert.equal(revH.status, 0, revH.stderr);
    assert.match(revH.stdout, /hard links; atomic rename broke the link/);
    assert.equal(fs.statSync(iso.queryPath).nlink, 1);
    assert.equal(fs.readFileSync(qStorePatched, 'utf8'), qPatchedText);

    // CONFLICT, duplicate label marker CONFLICT, and AMBIGUOUS*
    const conflictCases = [
      { content: qFull + '\n' + QUERY_TARGET.hunks[0].from + '\n', re: /CONFLICT/ },
      { content: qFull + '\n\t/* 2026-12-12 local patch: schedule/goal counts as activity (lastPromptAt) */\n', re: /CONFLICT/ },
      { content: qPristine + '\n' + QUERY_TARGET.hunks[0].from + '\n', re: /AMBIGUOUS\(2\)/ },
      { content: qFull + '\n' + QUERY_TARGET.hunks[0].to + '\n', re: /AMBIGUOUS_PATCHED\(2\)/ },
    ];
    fs.writeFileSync(iso.controlPath, cPristine, 'utf8');
    for (const c of conflictCases) {
      fs.writeFileSync(iso.queryPath, c.content, 'utf8');
      const r = runScript(['--check', '--dsh-root', iso.dshRoot], iso.env);
      assert.equal(r.status, 1);
      assert.match(r.stdout, c.re);
      assert.equal(runScript(['--dsh-root', iso.dshRoot], iso.env).status, 2);
      assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), c.content);
    }

    // CLI fail-closed guards (explicit --dsh-root must NOT fall back to DSH_ROOT)
    fs.writeFileSync(iso.queryPath, qPristine, 'utf8');
    assert.equal(runScript(['--check', '--revert', '--dsh-root', iso.dshRoot], iso.env).status, 1);
    assert.equal(runScript(['--dsh-root'], iso.env).status, 1);
    assert.equal(runScript(['--dsh-root', iso.dshRoot, '--dsh-root', iso.dshRoot], iso.env).status, 1);
    assert.equal(runScript(['--unknown', '--dsh-root', iso.dshRoot], iso.env).status, 1);
    const missingRoot = path.join(iso.tmp, 'nonexistent-root');
    assert.equal(runScript(['--check', '--dsh-root', missingRoot], { ...iso.env, DSH_ROOT: iso.dshRoot }).status, 1);

    // Invalid UTF-8 rejected without writes
    const badUtf8 = Buffer.concat([Buffer.from(qPristine, 'utf8'), Buffer.from([0xff, 0xfe, 0x80])]);
    fs.writeFileSync(iso.queryPath, badUtf8);
    assert.equal(runScript(['--check', '--dsh-root', iso.dshRoot], iso.env).status, 1);
    const badApp = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(badApp.status, 1);
    assert.match(badApp.stderr, /not valid UTF-8/);
    assert.equal(fs.readFileSync(iso.queryPath).equals(badUtf8), true);

    // UTF-8 BOM preserved byte-for-byte on apply
    fs.rmSync(iso.queryBak, { force: true });
    fs.rmSync(iso.controlBak, { force: true });
    const bomQ = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(qPristine, 'utf8')]);
    fs.writeFileSync(iso.queryPath, bomQ);
    fs.writeFileSync(iso.controlPath, cPristine, 'utf8');
    assert.equal(runScript(['--dsh-root', iso.dshRoot], iso.env).status, 0);
    assert.deepEqual(fs.readFileSync(iso.queryPath).subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.deepEqual(fs.readFileSync(iso.queryBak).subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));

    // Pure CRLF preservation across both targets (including inserted comment+code lines)
    fs.rmSync(iso.queryBak, { force: true });
    fs.rmSync(iso.controlBak, { force: true });
    fs.writeFileSync(iso.queryPath, qPristine.replace(/\n/g, '\r\n'), 'utf8');
    fs.writeFileSync(iso.controlPath, cPristine.replace(/\n/g, '\r\n'), 'utf8');
    assert.equal(runScript(['--dsh-root', iso.dshRoot], iso.env).status, 0);
    for (const p of [iso.queryPath, iso.controlPath]) {
      const text = fs.readFileSync(p, 'utf8');
      assert.ok(text.includes('\r\n'));
      assert.equal(text.replace(/\r\n/g, '').includes('\n'), false);
    }
    assert.equal(runScript(['--check', '--dsh-root', iso.dshRoot], iso.env).status, 0);

    // Symlink target + 0660 mode preservation + symlink script invocation
    fs.rmSync(iso.queryBak, { force: true });
    fs.rmSync(iso.controlBak, { force: true });
    const realCtrl = path.join(iso.tmp, 'real-controller.js');
    const scriptLink = path.join(iso.tmp, 'apply-a8-link.mjs');
    fs.writeFileSync(realCtrl, cPristine, 'utf8');
    fs.chmodSync(realCtrl, 0o660);
    fs.rmSync(iso.controlPath);
    fs.symlinkSync(realCtrl, iso.controlPath);
    fs.writeFileSync(iso.queryPath, qPristine, 'utf8');
    fs.symlinkSync(SCRIPT, scriptLink);
    const appSym = runScript(['--dsh-root', iso.dshRoot], iso.env, scriptLink);
    assert.equal(appSym.status, 0, appSym.stderr);
    assert.equal(fs.lstatSync(iso.controlPath).isSymbolicLink(), true);
    assert.equal(fs.statSync(realCtrl).mode & 0o777, 0o660);

    // Directory / symlink backups rejected on --revert and pristine apply
    fs.writeFileSync(iso.queryPath, qPristine, 'utf8');
    fs.writeFileSync(realCtrl, cPristine, 'utf8');
    fs.rmSync(iso.queryBak, { force: true });
    fs.rmSync(realCtrl + BACKUP_SUFFIX, { force: true });
    fs.mkdirSync(iso.queryBak);
    const outside = path.join(iso.tmp, 'outside-bak.js');
    fs.writeFileSync(outside, '/* DO_NOT_TOUCH */\n', 'utf8');
    fs.symlinkSync(outside, realCtrl + BACKUP_SUFFIX);
    assert.match(runScript(['--revert', '--dsh-root', iso.dshRoot], iso.env).stderr, /not a regular file/);
    assert.equal(runScript(['--dsh-root', iso.dshRoot], iso.env).status, 1);
    assert.equal(fs.readFileSync(iso.queryPath, 'utf8'), qPristine);
    assert.equal(fs.readFileSync(outside, 'utf8'), '/* DO_NOT_TOUCH */\n');
  } finally {
    iso.cleanup();
  }
});
