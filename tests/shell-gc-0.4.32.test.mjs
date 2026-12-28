import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  EDITS,
  inspectSource,
  patchSource,
} from '../patches/dsh-win-bash-shell-gc/apply-shell-gc-0.4.32.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'patches/dsh-win-bash-shell-gc/apply-shell-gc-0.4.32.mjs');
const PATCH_FILE = path.join(REPO_ROOT, 'patches/dsh-win-bash-shell-gc/shell-gc@0.4.32.patch');

// Minimal 0.4.32 ShellRegistry fixture matching upstream zhu1090093659/dsh-web@v0.4.32
// src/shell.ts and the exact compiled anchors from shell-gc@0.4.32.patch.
function makePristine0432Fixture() {
  return [
    'var ShellRegistry = class {',
    '\tshells = new Map();',
    '\tqueues = new WeakMap();',
    '\tconstructor(ctx, now = () => Date.now()) {',
    '\t\tthis.ctx = ctx;',
    '\t\tthis.now = now;',
    '\t}',
    '\tasync run(owner, runtime, cwd, command, budget) {',
    '\t\tconst previous = this.queues.get(owner) ?? Promise.resolve();',
    '\t\tconst current = previous.then(() => this.runSerialized(owner, runtime, cwd, command, budget));',
    '\t\tconst settled = current.then(() => void 0, () => void 0);',
    '\t\tthis.queues.set(owner, settled);',
    '\t\treturn await current;',
    '\t}',
    '\tasync runSerialized(owner, runtime, cwd, command, budget) {',
    '\t\tconst shell = await this.ensure(owner, runtime, cwd, budget.signal);',
    '\t\tconst marker = markerFor(randomUUID());',
    '\t\tconst stdout = new StreamTail("stdout", shell.cursor.stdout);',
    '\t\tconst stderr = new StreamTail("stderr", shell.cursor.stderr);',
    '\t\tshell.handle.stdin?.write(buildFrame(command, marker));',
    '\t\tconst deadline = this.now() + budget.timeoutMs;',
    '\t\tconst resume = () => {',
    '\t\t\tshell.cursor.stdout = stdout.consumed();',
    '\t\t\tshell.cursor.stderr = stderr.consumed();',
    '\t\t};',
    '\t\tfor (;;) {',
    '\t\t\tif (budget.signal?.aborted === true) {',
    '\t\t\t\tresume();',
    '\t\t\t\tawait this.dispose(owner, "the tool call was aborted");',
    '\t\t\t\tthrow new ShellUnavailableError("aborted", "aborted");',
    '\t\t\t}',
    '\t\t\tconst frame = readFrame(shell, stdout, stderr, marker);',
    '\t\t\tif (frame.outcome !== void 0) {',
    '\t\t\t\tconst result = complete(frame.outcome, stdout, stderr, budget);',
    '\t\t\t\tresume();',
    '\t\t\t\treturn result;',
    '\t\t\t}',
    '\t\t\tif (shell.exited) {',
    '\t\t\t\tresume();',
    '\t\t\t\tthis.shells.delete(owner);',
    '\t\t\t\tthrow new ShellUnavailableError("shell-exited", "exited");',
    '\t\t\t}',
    '\t\t\tif (this.now() > deadline) {',
    '\t\t\t\tawait this.dispose(owner, "the command exceeded its time budget");',
    '\t\t\t\tresume();',
    '\t\t\t\treturn { stdout: "", stderr: "", exitCode: 124 };',
    '\t\t\t}',
    '\t\t\tawait new Promise((resolve) => {',
    '\t\t\t\tsetTimeout(resolve, POLL_INTERVAL_MS);',
    '\t\t\t});',
    '\t\t}',
    '\t}',
    '\tasync ensure(owner, runtime, cwd, signal) {',
    '\t\tconst existing = this.shells.get(owner);',
    '\t\tif (existing !== void 0 && !existing.exited) return existing;',
    '\t\tif (existing !== void 0) this.shells.delete(owner);',
    '\t\tconst temp = "/tmp/dsh-win-bash-test";',
    '\t\tconst handle = { stdin: { write() {} } };',
    '\t\tconst shell = {',
    '\t\t\thandle,',
    '\t\t\ttemp,',
    '\t\t\texited: false,',
    '\t\t\tcursor: {',
    '\t\t\t\tstdout: 0,',
    '\t\t\t\tstderr: 0',
    '\t\t\t},',
    '\t\t\texitCode: null',
    '\t\t};',
    '\t\tconst markExited = (outcome) => {',
    '\t\t\tshell.exitCode = outcome.exitCode;',
    '\t\t\tshell.exited = true;',
    '\t\t};',
    '\t\tthis.shells.set(owner, shell);',
    '\t\treturn shell;',
    '\t}',
    '\tasync dispose(owner, reason) {',
    '\t\tconst shell = this.shells.get(owner);',
    '\t\tif (shell === void 0) return;',
    '\t\tthis.shells.delete(owner);',
    '\t\tawait terminate(shell, reason);',
    '\t}',
    '\tasync disposeAll(reason) {',
    '\t\tconst shells = [...this.shells.values()];',
    '\t\tthis.shells.clear();',
    '\t\tawait Promise.allSettled(shells.map((shell) => terminate(shell, reason)));',
    '\t}',
    '};',
    '',
  ].join('\n');
}

function makeLegacy0432Fixture(pristine = makePristine0432Fixture()) {
  let out = pristine;
  for (const edit of EDITS) {
    assert.equal(out.split(edit.from).length - 1, 1, `legacy build anchor ${edit.id}`);
    out = out.replace(edit.from, () => edit.legacyTo);
  }
  return out;
}

function applyUnified(source, patch) {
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
    const before = beforeLines.join('\n') + '\n';
    const after = afterLines.join('\n') + '\n';
    assert.equal(out.split(before).length - 1, 1, `reference diff hunk ${hunks + 1} anchor`);
    out = out.replace(before, () => after);
    hunks++;
  }
  assert.ok(hunks > 0, 'patch must contain at least one hunk');
  return out;
}

const tick = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function harness(source, env = {}) {
  let now = 0;
  const timers = [];
  const killed = [];
  let terminateHook;
  const ctx = {
    process: { env: { ...env } },
    Map,
    WeakMap,
    Promise,
    Number,
    Error,
    Date,
    randomUUID: () => 'id',
    markerFor: () => ({ begin: 'begin' }),
    buildFrame: () => '',
    StreamTail: class {
      consumed() {
        return 0;
      }
    },
    readFrame: (s) => {
      if (s.error) throw new Error('read failed');
      return { outcome: s.ready ? { stdout: 'ok', exitCode: 0 } : undefined };
    },
    complete: (o) => o,
    ShellUnavailableError: class extends Error {},
    POLL_INTERVAL_MS: 1,
    setTimeout: (r) => timers.push(r),
    terminate: async (s) => {
      killed.push(s);
      if (terminateHook) await terminateHook(s);
    },
  };
  const C = vm.runInNewContext(`${source}\nShellRegistry`, ctx);
  const r = new C({}, () => now);
  const shell = () => ({
    handle: { stdin: { write() {} } },
    cursor: { stdout: 0, stderr: 0 },
    exited: false,
    exitCode: null,
    lastUsedAt: 0,
  });
  return {
    r,
    shell,
    killed,
    ctx,
    setNow: (n) => {
      now = n;
    },
    setTerminate: (f) => {
      terminateHook = f;
    },
    pump: async () => {
      timers.splice(0).forEach((fn) => fn());
      await tick();
    },
  };
}

function setupIsolatedEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b13-0432-'));
  const target = path.join(
    tmp,
    '.dsh',
    'profiles',
    'web',
    'node_modules',
    '@linxin666',
    'dsh-win-bash',
    'lib',
    'index.js',
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return {
    tmp,
    target,
    pristine: target + '.pristine-shell-gc',
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp },
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

function runScript(args = [], env = process.env, script = SCRIPT) {
  return spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
}

test('reference diff parity: shell-gc@0.4.32.patch passes git apply --check and matches patchSource byte-for-byte', () => {
  const pristine = makePristine0432Fixture();
  const patch = fs.readFileSync(PATCH_FILE, 'utf8');
  const fromPatch = applyUnified(pristine, patch);
  const fromScript = patchSource(pristine);
  assert.equal(fromScript.status, 'applied');
  assert.equal(fromPatch, fromScript.output);

  // Build a padded file placing the 4 hunk contexts at declared line numbers (1173, 1199, 1249, 1280)
  const hunks = patch.split(/^@@.*@@.*$/m).slice(1).map((h) =>
    h.split('\n').filter((l) => /^[ \-]/.test(l)).map((l) => l.slice(1)),
  );
  const lines = new Array(1300).fill('// pad');
  const starts = [1173, 1199, 1249, 1280];
  for (let idx = 0; idx < starts.length; idx++) {
    for (let j = 0; j < hunks[idx].length; j++) {
      lines[starts[idx] - 1 + j] = hunks[idx][j];
    }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b13-gitapply-'));
  try {
    const filePath = path.join(tmpDir, '@linxin666/dsh-win-bash/lib/index.js');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
    const check = spawnSync('git', ['apply', '--check', '-p1', PATCH_FILE], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.equal(check.status, 0, `git apply --check failed: ${check.stderr}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('old-fails / new-passes: pre-ensure lease, sweepIdle async recheck, gcUncertain, and IDLE_MS validation', async () => {
  const pristine = makePristine0432Fixture();
  const legacy = makeLegacy0432Fixture(pristine);
  const patched = patchSource(pristine).output;

  // 1) Lease acquired before ensure() yields protects stale shell from another owner's sweep
  for (const [src, expectedKills] of [[legacy, 1], [patched, 0]]) {
    const h = harness(src);
    const owner = {};
    const other = {};
    const s = h.shell();
    const wait = deferred();
    h.r.shells.set(owner, s);
    h.setNow(40 * 60000);
    h.r.ensure = () => wait.promise;
    const p = h.r.runSerialized(owner, {}, '.', 'cmd', { timeoutMs: 10000000 });
    await h.r.sweepIdle(other);
    assert.equal(h.killed.length, expectedKills, 'pre-ensure sweep kill count');
    wait.resolve(s);
    await tick();
    h.setNow(80 * 60000);
    await h.r.sweepIdle(other);
    assert.equal(h.killed.length, expectedKills, 'mid-run sweep kill count');
    s.ready = true;
    await h.pump();
    await p;
    if (expectedKills === 0) {
      assert.equal(h.r.activeRuns.size, 0);
      assert.equal(s.lastUsedAt, 80 * 60000);
    }
  }

  // 2a) sweepIdle rechecks replacement identity after async terminate of an earlier victim
  for (const [src, expectedNames] of [[legacy, ['sA', 'sB_rep']], [patched, ['sA']]]) {
    const h = harness(src);
    const a = {};
    const b = {};
    const sa = Object.assign(h.shell(), { name: 'sA' });
    const sb = Object.assign(h.shell(), { name: 'sB' });
    const rep = Object.assign(h.shell(), { name: 'sB_rep' });
    const wait = deferred();
    h.setNow(40 * 60000);
    h.r.shells.set(a, sa);
    h.r.shells.set(b, sb);
    h.setTerminate((s) => (s === sa ? wait.promise : undefined));
    const p = h.r.sweepIdle({});
    await tick();
    h.r.shells.set(b, rep);
    wait.resolve();
    await p;
    assert.deepEqual(h.killed.map((s) => s.name), expectedNames);
    if (src === patched) assert.equal(h.r.shells.get(b), rep);
  }

  // 2b) sweepIdle rechecks newly active owner after async terminate of an earlier victim
  for (const [src, expectedNames] of [[legacy, ['sA', 'sB']], [patched, ['sA']]]) {
    const h = harness(src);
    const a = {};
    const b = {};
    const sa = Object.assign(h.shell(), { name: 'sA' });
    const sb = Object.assign(h.shell(), { name: 'sB' });
    const wait = deferred();
    const bEnsure = deferred();
    h.setNow(40 * 60000);
    h.r.shells.set(a, sa);
    h.r.shells.set(b, sb);
    h.setTerminate((s) => (s === sa ? wait.promise : undefined));
    const p = h.r.sweepIdle({});
    await tick();
    let pB;
    if (src === patched) {
      // Exercises lazy this.activeRuns initialization + sweepIdle recheck together
      h.r.ensure = () => bEnsure.promise;
      pB = h.r.runSerialized(b, {}, '.', 'cmd', { timeoutMs: 10000 });
    } else {
      sb.activeRuns = 1;
    }
    wait.resolve();
    await p;
    assert.deepEqual(h.killed.map((s) => s.name), expectedNames);
    if (src === patched) {
      assert.equal(h.r.shells.get(b), sb);
      sb.ready = true;
      bEnsure.resolve(sb);
      await tick();
      await h.pump();
      await pB;
      assert.equal(h.r.activeRuns.size, 0);
    }
  }

  // 3) Read/write error before frame.outcome marks gcUncertain (sticky until exited);
  //    post-outcome complete() error and shell.exited branch do NOT mark gcUncertain.
  for (const [src, expectedKillsWhileLive] of [[legacy, 1], [patched, 0]]) {
    const h = harness(src);
    const o = {};
    const s = h.shell();
    s.error = true;
    h.r.shells.set(o, s);
    h.r.ensure = async () => s;
    h.setNow(17);
    await assert.rejects(h.r.runSerialized(o, {}, '.', 'x', { timeoutMs: 1000 }), /read failed/);
    assert.equal(s.lastUsedAt, 17);
    h.setNow(40 * 60000);
    await h.r.sweepIdle({});
    assert.equal(h.killed.length, expectedKillsWhileLive);
    if (src === patched) {
      assert.equal(s.gcUncertain, true);
      assert.equal(h.r.activeRuns.size, 0);
      // Recovered call does not clear sticky gcUncertain
      s.error = false;
      s.ready = true;
      await h.r.runSerialized(o, {}, '.', 'recovered', { timeoutMs: 1000 });
      assert.equal(s.gcUncertain, true);
      h.setNow(80 * 60000);
      await h.r.sweepIdle({});
      assert.equal(h.killed.length, 0);
      // Once exited, uncertain shell IS reclaimed
      s.exited = true;
      await h.r.sweepIdle({});
      assert.equal(h.killed.length, 1);
    }
  }

  {
    const h = harness(patched);
    const o = {};
    const s = h.shell();
    s.handle.stdin.write = () => {
      throw new Error('write failed');
    };
    h.r.shells.set(o, s);
    h.r.ensure = async () => s;
    await assert.rejects(h.r.runSerialized(o, {}, '.', 'x', { timeoutMs: 1000 }), /write failed/);
    assert.equal(s.gcUncertain, true);
    assert.equal(h.r.activeRuns.size, 0);
  }

  {
    const h = harness(patched);
    const o = {};
    const s = h.shell();
    s.exited = true;
    h.r.shells.set(o, s);
    h.r.ensure = async () => s;
    await assert.rejects(h.r.runSerialized(o, {}, '.', 'x', { timeoutMs: 1000 }), /exited/);
    assert.equal(s.gcUncertain, undefined);
    assert.equal(h.r.activeRuns.size, 0);
  }

  {
    const h = harness(patched);
    const o = {};
    const s = h.shell();
    s.ready = true;
    h.r.shells.set(o, s);
    h.r.ensure = async () => s;
    h.ctx.complete = () => {
      throw new Error('format failed');
    };
    await assert.rejects(h.r.runSerialized(o, {}, '.', 'x', { timeoutMs: 1000 }), /format failed/);
    assert.equal(s.gcUncertain, undefined);
    assert.equal(h.r.activeRuns.size, 0);
  }

  // 4) Invalid DSH_WIN_BASH_IDLE_MS falls back to 1800000 ms (legacy -1 killed fresh 0ms shell)
  {
    const hOld = harness(legacy, { DSH_WIN_BASH_IDLE_MS: '-1' });
    const o = {};
    hOld.r.shells.set(o, hOld.shell());
    hOld.setNow(0);
    await hOld.r.sweepIdle({});
    assert.equal(hOld.killed.length, 1);
  }
  for (const badVal of ['-1', '0', 'NaN', 'Infinity', '-Infinity', 'abc', '  ', '']) {
    const hNew = harness(patched, { DSH_WIN_BASH_IDLE_MS: badVal });
    const o = {};
    hNew.r.shells.set(o, hNew.shell());
    hNew.setNow(1000);
    await hNew.r.sweepIdle({});
    assert.equal(hNew.killed.length, 0, `bad DSH_WIN_BASH_IDLE_MS=${JSON.stringify(badVal)} must fallback`);
    hNew.setNow(1800000);
    await hNew.r.sweepIdle({});
    assert.equal(hNew.killed.length, 1, `fallback 1800000ms still reclaims idle shell for ${JSON.stringify(badVal)}`);
  }

  // 5) Non-finite lastUsedAt or clock NaN must never kill a live shell
  for (const badTs of [NaN, -Infinity, Infinity]) {
    const h = harness(patched);
    const o = {};
    const s = h.shell();
    s.lastUsedAt = badTs;
    h.r.shells.set(o, s);
    h.setNow(40 * 60000);
    await h.r.sweepIdle({});
    assert.equal(h.killed.length, 0, `non-finite lastUsedAt=${badTs} must be spared`);
  }
  {
    const h = harness(patched);
    const o = {};
    h.r.shells.set(o, h.shell());
    h.setNow(NaN);
    await h.r.sweepIdle({});
    assert.equal(h.killed.length, 0, 'NaN clock must not kill live shell');
  }

  // 6) terminate() failure inside sweepIdle warns and still sweeps remaining idle shells
  {
    const warnings = [];
    const h = harness(patched);
    h.r.ctx = { logger: { warn: (m) => warnings.push(m) } };
    const a = {};
    const b = {};
    const sa = h.shell();
    const sb = h.shell();
    h.r.shells.set(a, sa);
    h.r.shells.set(b, sb);
    h.setTerminate((s) => {
      if (s === sa) throw new Error('boom');
    });
    h.setNow(40 * 60000);
    await h.r.sweepIdle({});
    assert.equal(h.killed.length, 2);
    assert.equal(h.r.shells.size, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /boom/);
  }
});

test('runtime semantics: real ensure record, idle/exited reclaim, keep/recent, timeout/abort/ensure-failure leases, overlap, replaced finalizer', async () => {
  const patched = patchSource(makePristine0432Fixture()).output;

  // Real ensure() exercises B13-record initialization (lastUsedAt: this.now())
  {
    const h = harness(patched);
    h.setNow(424242);
    const o = {};
    const created = await h.r.ensure(o, {}, '.', undefined);
    assert.equal(created.lastUsedAt, 424242);
    assert.equal(h.r.shells.get(o), created);
  }

  // Idle/exited reclaimed; keep and recent kept
  {
    const h = harness(patched);
    const a = {};
    const b = {};
    const c = {};
    const d = {};
    for (const owner of [a, b, c, d]) h.r.shells.set(owner, h.shell());
    h.r.shells.get(c).lastUsedAt = 35 * 60000;
    h.r.shells.get(d).exited = true;
    h.setNow(40 * 60000);
    await h.r.sweepIdle(b);
    assert.equal(h.r.shells.has(a), false);
    assert.equal(h.r.shells.has(b), true);
    assert.equal(h.r.shells.has(c), true);
    assert.equal(h.r.shells.has(d), false);
    assert.equal(h.killed.length, 2);
  }

  // Timeout disposes through upstream path and releases lease
  {
    const h = harness(patched);
    const o = {};
    const s = h.shell();
    h.r.shells.set(o, s);
    h.r.ensure = async () => s;
    const p = h.r.run(o, {}, '.', 'long', { timeoutMs: 5 });
    await tick();
    h.setNow(10);
    await h.pump();
    assert.equal((await p).exitCode, 124);
    assert.equal(h.killed.length, 1);
    assert.equal(h.r.activeRuns.size, 0);
    assert.equal(h.r.shells.has(o), false);
  }

  // Abort disposes through upstream path and releases lease
  {
    const h = harness(patched);
    const o = {};
    const s = h.shell();
    h.r.shells.set(o, s);
    h.r.ensure = async () => s;
    await assert.rejects(h.r.run(o, {}, '.', 'long', { signal: { aborted: true }, timeoutMs: 1000 }));
    assert.equal(h.killed.length, 1);
    assert.equal(h.r.activeRuns.size, 0);
  }

  // Failed ensure releases lease
  {
    const h = harness(patched);
    h.r.ensure = async () => {
      throw new Error('ensure failed');
    };
    await assert.rejects(h.r.run({}, {}, '.', 'x', { timeoutMs: 1000 }), /ensure failed/);
    assert.equal(h.r.activeRuns.size, 0);
  }

  // Overlapping runSerialized() calls retain lease until all settle
  {
    const h = harness(patched);
    const o = {};
    const s = h.shell();
    const w1 = deferred();
    const w2 = deferred();
    let i = 0;
    h.r.shells.set(o, s);
    h.r.ensure = () => [w1, w2][i++].promise;
    const p1 = h.r.runSerialized(o, {}, '.', 'a', { timeoutMs: 100000 });
    const p2 = h.r.runSerialized(o, {}, '.', 'b', { timeoutMs: 100000 });
    assert.equal(h.r.activeRuns.get(o), 2);
    s.ready = true;
    w1.resolve(s);
    await p1;
    assert.equal(h.r.activeRuns.get(o), 1);
    h.setNow(60 * 60000);
    await h.r.sweepIdle({});
    assert.equal(h.killed.length, 0);
    w2.resolve(s);
    await p2;
    assert.equal(h.r.activeRuns.size, 0);
  }

  // Finalizer does not refresh a replacement shell
  {
    const h = harness(patched);
    const o = {};
    const s = h.shell();
    const replacement = h.shell();
    h.r.shells.set(o, s);
    h.r.ensure = async () => s;
    const p = h.r.run(o, {}, '.', 'x', { timeoutMs: 10000 });
    await tick();
    h.r.shells.set(o, replacement);
    h.setNow(123);
    s.ready = true;
    await h.pump();
    await p;
    assert.equal(replacement.lastUsedAt, 0);
  }
});

test('full CLI lifecycle: no-backup revert refused, apply -> check -> reapply -> revert -> check', () => {
  const iso = setupIsolatedEnv();
  try {
    const pristine = makePristine0432Fixture();
    fs.writeFileSync(iso.target, pristine, 'utf8');

    const revNoBak = runScript(['--revert', '--target', iso.target], iso.env);
    assert.equal(revNoBak.status, 1);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), pristine);

    // Default target resolution via HOME works when --target omitted
    const chk0 = runScript(['--check'], iso.env);
    assert.equal(chk0.status, 1);
    assert.match(chk0.stdout, /PENDING/);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), pristine);

    const app1 = runScript(['--target', iso.target], iso.env);
    assert.equal(app1.status, 0, app1.stderr);
    assert.match(app1.stdout, /WRITTEN/);
    const patchedBytes = fs.readFileSync(iso.target, 'utf8');
    assert.equal(fs.readFileSync(iso.pristine, 'utf8'), pristine);

    const chk1 = runScript(['--check', '--target', iso.target], iso.env);
    assert.equal(chk1.status, 0, chk1.stdout);
    assert.match(chk1.stdout, /ALL PATCHED \(4\/4\)/);

    const app2 = runScript(['--target', iso.target], iso.env);
    assert.equal(app2.status, 0, app2.stderr);
    assert.match(app2.stdout, /ALREADY_PATCHED/);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), patchedBytes);

    const rev = runScript(['--revert', '--target', iso.target], iso.env);
    assert.equal(rev.status, 0, rev.stderr);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), pristine);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 1);

    assert.deepEqual(fs.readdirSync(path.dirname(iso.target)).filter((f) => f.includes('.tmp.')), []);
  } finally {
    iso.cleanup();
  }
});

test('in-place upgrade from legacy 0.4.32, partial repair, and backup preservation', () => {
  const iso = setupIsolatedEnv();
  try {
    const pristine = makePristine0432Fixture();
    const legacy = makeLegacy0432Fixture(pristine);
    const full = patchSource(pristine).output;

    // Legacy 0.4.32 with existing backup preserves .pristine-shell-gc
    const sentinel = '/* ORIGINAL_0432_BACKUP */\n';
    fs.writeFileSync(iso.target, legacy, 'utf8');
    fs.writeFileSync(iso.pristine, sentinel, 'utf8');
    const chk = runScript(['--check', '--target', iso.target], iso.env);
    assert.equal(chk.status, 1);
    assert.equal((chk.stdout.match(/LEGACY/g) ?? []).length, 4);
    assert.equal(inspectSource(legacy).allPatched, false);

    const up = runScript(['--target', iso.target], iso.env);
    assert.equal(up.status, 0, up.stderr);
    assert.match(up.stdout, /UPGRADED/);
    assert.equal(fs.readFileSync(iso.pristine, 'utf8'), sentinel);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 0);

    // Legacy without backup upgrades cleanly without creating .pristine-shell-gc
    fs.rmSync(iso.pristine, { force: true });
    fs.writeFileSync(iso.target, legacy, 'utf8');
    const upNoBak = runScript(['--target', iso.target], iso.env);
    assert.equal(upNoBak.status, 0, upNoBak.stderr);
    assert.match(upNoBak.stdout, /UPGRADED/);
    assert.match(upNoBak.stderr, /skipping backup creation/);
    assert.equal(fs.existsSync(iso.pristine), false);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 0);

    // Partial 3/4 PATCHED + 1/4 PENDING repairs without creating .pristine-shell-gc
    const partialPending = full.replace(EDITS[0].to, () => EDITS[0].from);
    fs.writeFileSync(iso.target, partialPending, 'utf8');
    const rep = runScript(['--target', iso.target], iso.env);
    assert.equal(rep.status, 0, rep.stderr);
    assert.match(rep.stdout, /REPAIRED/);
    assert.match(rep.stderr, /skipping backup creation/);
    assert.equal(fs.existsSync(iso.pristine), false);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 0);

    // Pristine apply with differing existing backup warns and preserves backup
    fs.writeFileSync(iso.pristine, sentinel, 'utf8');
    fs.writeFileSync(iso.target, pristine, 'utf8');
    const warnApp = runScript(['--target', iso.target], iso.env);
    assert.equal(warnApp.status, 0, warnApp.stderr);
    assert.match(warnApp.stderr, /existing backup differs/);
    assert.equal(fs.readFileSync(iso.pristine, 'utf8'), sentinel);
  } finally {
    iso.cleanup();
  }
});

test('hardlink protection: apply and --revert break pnpm-style hard links without mutating store copy', () => {
  const iso = setupIsolatedEnv();
  try {
    const pristine = makePristine0432Fixture();
    const storeCopy = path.join(iso.tmp, 'pnpm-store-index.js');
    fs.writeFileSync(iso.target, pristine, 'utf8');
    fs.linkSync(iso.target, storeCopy);
    assert.equal(fs.statSync(iso.target).nlink, 2);

    const app = runScript(['--target', iso.target], iso.env);
    assert.equal(app.status, 0, app.stderr);
    assert.match(app.stdout, /hard links; atomic rename broke the link/);
    assert.equal(fs.statSync(iso.target).nlink, 1);
    assert.equal(fs.readFileSync(storeCopy, 'utf8'), pristine);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 0);

    // Hardlink created before --revert must also remain untouched
    const storePatchedCopy = path.join(iso.tmp, 'pnpm-store-patched.js');
    const patchedContent = fs.readFileSync(iso.target, 'utf8');
    fs.linkSync(iso.target, storePatchedCopy);
    assert.equal(fs.statSync(iso.target).nlink, 2);

    const rev = runScript(['--revert', '--target', iso.target], iso.env);
    assert.equal(rev.status, 0, rev.stderr);
    assert.match(rev.stdout, /hard links; atomic rename broke the link/);
    assert.equal(fs.statSync(iso.target).nlink, 1);
    assert.equal(fs.readFileSync(storePatchedCopy, 'utf8'), patchedContent);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), pristine);
  } finally {
    iso.cleanup();
  }
});

test('strict --check, CLI guards, invalid UTF-8, BOM, CRLF/mixed EOL, symlink/mode, and backup validation', () => {
  const iso = setupIsolatedEnv();
  try {
    const pristine = makePristine0432Fixture();
    const full = patchSource(pristine).output;
    const legacy = makeLegacy0432Fixture(pristine);

    // Marker-only fake green rejected
    const markerOnly = [
      '/* B13 active-run lease v2 */',
      '/* Recheck identity and active leases after every asynchronous termination */',
      '/* DSH_WIN_BASH_IDLE_MS */',
    ].join('\n');
    fs.writeFileSync(iso.target, markerOnly, 'utf8');
    const rM = runScript(['--check', '--target', iso.target], iso.env);
    assert.equal(rM.status, 1);
    assert.match(rM.stdout, /MARKER_ONLY/);
    assert.match(rM.stdout, /MISSING/);
    assert.equal(runScript(['--target', iso.target], iso.env).status, 2);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), markerOnly);

    // Ambiguous duplicates: PENDING(2), PATCHED(2), LEGACY(2)
    const dupCases = [
      { content: pristine + '\n' + EDITS[0].from + '\n', pattern: /AMBIGUOUS\(2\)/ },
      { content: full + '\n' + EDITS[0].to + '\n', pattern: /AMBIGUOUS_PATCHED\(2\)/ },
      { content: legacy + '\n' + EDITS[0].legacyTo + '\n', pattern: /AMBIGUOUS_LEGACY\(2\)/ },
    ];
    for (const c of dupCases) {
      fs.writeFileSync(iso.target, c.content, 'utf8');
      const r = runScript(['--check', '--target', iso.target], iso.env);
      assert.equal(r.status, 1);
      assert.match(r.stdout, c.pattern);
      assert.equal(runScript(['--target', iso.target], iso.env).status, 2);
    }

    // Coexistence CONFLICT: to+from, to+legacyTo, legacyTo+from
    const conflictCases = [
      full + '\n' + EDITS[0].from + '\n',
      full + '\n' + EDITS[0].legacyTo + '\n',
      legacy + '\n' + EDITS[0].from + '\n',
    ];
    for (const content of conflictCases) {
      fs.writeFileSync(iso.target, content, 'utf8');
      const r = runScript(['--check', '--target', iso.target], iso.env);
      assert.equal(r.status, 1);
      assert.match(r.stdout, /CONFLICT/);
      assert.equal(runScript(['--target', iso.target], iso.env).status, 2);
      assert.equal(fs.readFileSync(iso.target, 'utf8'), content);
    }

    // CLI fail-closed guards
    fs.writeFileSync(iso.target, pristine, 'utf8');
    assert.equal(runScript(['--check', '--revert', '--target', iso.target], iso.env).status, 1);
    assert.equal(runScript(['--target'], iso.env).status, 1);
    assert.equal(runScript(['--target', iso.target, '--target', iso.target], iso.env).status, 1);
    assert.equal(runScript(['--unknown', '--target', iso.target], iso.env).status, 1);
    assert.equal(runScript(['--check', '--target', iso.tmp], iso.env).status, 1);

    // Invalid UTF-8 rejected without writes
    const badUtf8 = Buffer.concat([Buffer.from(pristine, 'utf8'), Buffer.from([0xff, 0xfe, 0x80])]);
    fs.writeFileSync(iso.target, badUtf8);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 1);
    const badApp = runScript(['--target', iso.target], iso.env);
    assert.equal(badApp.status, 1);
    assert.match(badApp.stderr, /not valid UTF-8/);
    assert.equal(fs.readFileSync(iso.target).equals(badUtf8), true);

    // UTF-8 BOM preserved byte-for-byte on apply
    const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(pristine, 'utf8')]);
    fs.writeFileSync(iso.target, bomBuf);
    assert.equal(runScript(['--target', iso.target], iso.env).status, 0);
    const bomOut = fs.readFileSync(iso.target);
    assert.deepEqual(bomOut.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.deepEqual(fs.readFileSync(iso.pristine).subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));

    // Pure CRLF preservation
    fs.rmSync(iso.pristine, { force: true });
    fs.writeFileSync(iso.target, pristine.replace(/\n/g, '\r\n'), 'utf8');
    assert.equal(runScript(['--target', iso.target], iso.env).status, 0);
    const crlfOut = fs.readFileSync(iso.target, 'utf8');
    assert.ok(crlfOut.includes('\r\n'));
    assert.equal(crlfOut.replace(/\r\n/g, '').includes('\n'), false);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 0);

    // Mixed EOL leaves unrelated lines untouched, and per-hunk mixed EOL (1 CRLF + 3 LF) preserves each hunk's EOL
    fs.rmSync(iso.pristine, { force: true });
    const mixed = pristine + '// unrelated-crlf\r\n// unrelated-lf\n';
    fs.writeFileSync(iso.target, mixed, 'utf8');
    assert.equal(runScript(['--target', iso.target], iso.env).status, 0);
    const mixedOut = fs.readFileSync(iso.target, 'utf8');
    assert.ok(mixedOut.endsWith('// unrelated-crlf\r\n// unrelated-lf\n'));
    assert.equal(mixedOut.split('\r\n').length - 1, 1);

    fs.rmSync(iso.pristine, { force: true });
    const perHunkMixed = pristine.replace(EDITS[0].from, () => EDITS[0].from.replace(/\n/g, '\r\n'));
    fs.writeFileSync(iso.target, perHunkMixed, 'utf8');
    assert.equal(runScript(['--target', iso.target], iso.env).status, 0);
    const perHunkOut = fs.readFileSync(iso.target, 'utf8');
    assert.ok(perHunkOut.includes(EDITS[0].to.replace(/\n/g, '\r\n')));
    assert.ok(perHunkOut.includes(EDITS[1].to));
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 0);

    // Symlink target + explicit 0660 mode preservation (overrides default 0022 umask) + symlink script invocation
    const realFile = path.join(iso.tmp, 'real-index.js');
    const linkFile = path.join(iso.tmp, 'link-index.js');
    const scriptLink = path.join(iso.tmp, 'apply-b13-link.mjs');
    fs.writeFileSync(realFile, pristine, 'utf8');
    fs.chmodSync(realFile, 0o660);
    fs.symlinkSync(realFile, linkFile);
    fs.symlinkSync(SCRIPT, scriptLink);
    const appLink = runScript(['--target', linkFile], iso.env, scriptLink);
    assert.equal(appLink.status, 0, appLink.stderr);
    assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true);
    assert.equal(fs.statSync(realFile).mode & 0o777, 0o660);
    assert.equal(runScript(['--check', '--target', realFile], iso.env, scriptLink).status, 0);

    // Directory and symlink .pristine-shell-gc backups rejected on --revert and pristine apply
    const dirTarget = path.join(iso.tmp, 'dir-bak-index.js');
    fs.writeFileSync(dirTarget, pristine, 'utf8');
    fs.mkdirSync(dirTarget + '.pristine-shell-gc');
    assert.match(runScript(['--revert', '--target', dirTarget], iso.env).stderr, /not a regular file/);
    assert.equal(runScript(['--target', dirTarget], iso.env).status, 1);
    assert.equal(fs.readFileSync(dirTarget, 'utf8'), pristine);

    const symTarget = path.join(iso.tmp, 'sym-bak-index.js');
    const symDest = path.join(iso.tmp, 'outside-backup.js');
    fs.writeFileSync(symTarget, pristine, 'utf8');
    fs.writeFileSync(symDest, '/* DO_NOT_TOUCH */\n', 'utf8');
    fs.symlinkSync(symDest, symTarget + '.pristine-shell-gc');
    assert.match(runScript(['--revert', '--target', symTarget], iso.env).stderr, /not a regular file/);
    assert.equal(runScript(['--target', symTarget], iso.env).status, 1);
    assert.equal(fs.readFileSync(symTarget, 'utf8'), pristine);

    // Legacy upgrade with non-regular backup path warns with bak.error and leaves it untouched
    fs.writeFileSync(symTarget, legacy, 'utf8');
    const upSym = runScript(['--target', symTarget], iso.env);
    assert.equal(upSym.status, 0, upSym.stderr);
    assert.match(upSym.stdout, /UPGRADED/);
    assert.match(upSym.stderr, /not a regular file/);
    assert.equal(fs.lstatSync(symTarget + '.pristine-shell-gc').isSymbolicLink(), true);
    assert.equal(fs.readFileSync(symDest, 'utf8'), '/* DO_NOT_TOUCH */\n');
  } finally {
    iso.cleanup();
  }
});
