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
} from '../patches/dsh-api-session-controller/apply-conversation-first-rc3.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RC3_SCRIPT = path.join(REPO_ROOT, 'patches/dsh-api-session-controller/apply-conversation-first-rc3.mjs');

// Minimal minified client.js fixture matching dsh-api-session-controller@0.3.0-rc.4 anchors.
function makePristineClientFixture() {
  return [
    'class Manager{constructor(){this.sessions=new Map();this.summaries=[];}subagentAddress(id){return id===`sub-1`?{parentSessionId:`session-parent`}:void 0;}projectionValues(){return void 0;}resolveTarget(target){const id=target;const address=this.subagentAddress(id);if(typeof target===`string`&&!this.sessions.has(id)&&!this.summaries.some(summary=>summary.sessionId===id)&&address===void 0)throw new Error(`sessions.retain: unknown session ${id}`);return id;}}',
    'class Service{constructor(manager){this.manager=manager;this.scopes=new Map();this.projected=0;this.list={snap:{byId:{}},getSnapshot(){return this.snap;},set(v){this.snap=v;}};}retainScope(id){if(this.list.getSnapshot().byId[id]===void 0&&this.manager.subagentAddress(id)!==void 0)this.projectList();}projectList(){const previousById=this.list.getSnapshot().byId;const byId={};for(const[id,record]of this.scopes){if(byId[id]!==void 0)continue;const address=this.manager.subagentAddress(id);if(address===void 0)continue;const previous=previousById[id];const snapshot=record.session.getSnapshot();byId[id]={...previous??{id,displayTitle:id,updatedAt:0},running:snapshot.running,retainedBy:record.retention.retainedBy,blank:snapshot.blank,parentId:address.parentSessionId,origin:`subagent`,};}this.projected++;this.list.set({byId});}}',
    '',
  ].join('\n');
}

function setupIsolatedEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a9-rc3-'));
  const dshRoot = path.join(tmp, 'npm-global/node_modules/@deepseek-ai/dsh');
  const target = path.join(dshRoot, 'node_modules/@deepseek-ai/dsh-api-session-controller/lib/client.js');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return {
    tmp,
    dshRoot,
    target,
    pristine: target + '.pristine-cf',
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp },
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

function runScript(args = [], env = process.env, script = RC3_SCRIPT) {
  return spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
}

test('runtime behavior: A16 deep-link, A17a/b/d provisional rows (Date.now), and A17c re-project', () => {
  const patched = patchSource(makePristineClientFixture());
  assert.equal(patched.status, 'applied');
  assert.doesNotMatch(patched.output, /previous\?\.updatedAt\?\?Date\.now\(\)/);

  const fixedNow = 1766900000000;
  const ctx = { Map, Object, Error, Date: { now: () => fixedNow } };
  vm.runInNewContext(`${patched.output}\nthis.Manager=Manager;this.Service=Service;`, ctx);

  const mgr = new ctx.Manager();
  assert.equal(mgr.resolveTarget('session-abc'), 'session-abc');
  assert.throws(() => mgr.resolveTarget('bogus-id'), /sessions\.retain: unknown session bogus-id/);

  const svc = new ctx.Service(mgr);
  svc.scopes.set('session-top', {
    session: { getSnapshot: () => ({ running: true, blank: false }) },
    retention: { retainedBy: { mainView: true } },
  });
  svc.scopes.set('session-idle', {
    session: { getSnapshot: () => ({ running: false, blank: true }) },
    retention: { retainedBy: {} },
  });
  svc.scopes.set('sub-1', {
    session: { getSnapshot: () => ({ running: false, blank: false }) },
    retention: { retainedBy: {} },
  });

  svc.retainScope('session-top');
  assert.equal(svc.projected, 1);

  const byId = svc.list.getSnapshot().byId;
  // Retained top-level session gets provisional row with Date.now() and no subagent fields
  assert.equal(byId['session-top'].id, 'session-top');
  assert.equal(byId['session-top'].updatedAt, fixedNow);
  assert.equal('parentId' in byId['session-top'], false);
  assert.equal('origin' in byId['session-top'], false);
  // Unretained top-level session without previous row is skipped
  assert.equal(byId['session-idle'], undefined);
  // Subagent session keeps parentId and origin
  assert.equal(byId['sub-1'].parentId, 'session-parent');
  assert.equal(byId['sub-1'].origin, 'subagent');

  // Existing previous row retains its previous updatedAt
  byId['session-top'].updatedAt = 123456789;
  svc.projectList();
  assert.equal(svc.list.getSnapshot().byId['session-top'].updatedAt, 123456789);
});

test('full CLI lifecycle: no-backup revert refused, apply -> check -> reapply -> revert -> check', () => {
  const iso = setupIsolatedEnv();
  try {
    const pristine = makePristineClientFixture();
    fs.writeFileSync(iso.target, pristine, 'utf8');

    // No-backup --revert fails closed and leaves file untouched
    const revNoBak = runScript(['--revert', '--target', iso.target], iso.env);
    assert.equal(revNoBak.status, 1);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), pristine);

    // Fresh --check on pristine reports PENDING and exits 1 without writes
    const chk0 = runScript(['--check', '--dsh-root', iso.dshRoot], iso.env);
    assert.equal(chk0.status, 1);
    assert.match(chk0.stdout, /PENDING/);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), pristine);

    // Fresh apply via --dsh-root
    const app1 = runScript(['--dsh-root', iso.dshRoot], iso.env);
    assert.equal(app1.status, 0, app1.stderr);
    const patchedBytes = fs.readFileSync(iso.target, 'utf8');
    assert.ok(fs.existsSync(iso.pristine));
    assert.equal(fs.readFileSync(iso.pristine, 'utf8'), pristine);

    // Check passes 5/5
    const chk1 = runScript(['--check', '--target', iso.target], iso.env);
    assert.equal(chk1.status, 0, chk1.stdout);
    assert.match(chk1.stdout, /ALL PATCHED \(5\/5\)/);

    // Reapply is strict idempotent no-op
    const app2 = runScript(['--target', iso.target], iso.env);
    assert.equal(app2.status, 0, app2.stderr);
    assert.match(app2.stdout, /ALREADY_PATCHED/);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), patchedBytes);

    // Revert restores exact pristine bytes and check returns 1
    const rev = runScript(['--revert', '--target', iso.target], iso.env);
    assert.equal(rev.status, 0, rev.stderr);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), pristine);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 1);

    // No stray atomic temp files remain
    assert.deepEqual(fs.readdirSync(path.dirname(iso.target)).filter((f) => f.includes('.tmp.')), []);
  } finally {
    iso.cleanup();
  }
});

test('strict --check rejects marker-only, partial, missing, and ambiguous anchors without writing', () => {
  const iso = setupIsolatedEnv();
  try {
    // 5 marker comments only must fail --check and refuse apply
    const markerOnly = EDITS.map((e) => `/* ${e.marker} */`).join('\n') + '\n';
    fs.writeFileSync(iso.target, markerOnly, 'utf8');
    const rM = runScript(['--check', '--target', iso.target], iso.env);
    assert.equal(rM.status, 1);
    assert.match(rM.stdout, /MARKER_ONLY/);
    assert.equal(runScript(['--target', iso.target], iso.env).status, 2);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), markerOnly);

    // Partial (4/5 patched, A17c reverted)
    const full = patchSource(makePristineClientFixture()).output;
    const partial = full.replace(EDITS[4].to, 'DRIFTED_A17C');
    fs.writeFileSync(iso.target, partial, 'utf8');
    const rP = runScript(['--check', '--target', iso.target], iso.env);
    assert.equal(rP.status, 1);
    assert.match(rP.stdout, /A17c\s+MISSING/);
    assert.equal(runScript(['--target', iso.target], iso.env).status, 2);

    // Ambiguous duplicate anchor
    const dup = makePristineClientFixture() + '\n' + EDITS[0].from + '\n';
    fs.writeFileSync(iso.target, dup, 'utf8');
    const rDup = runScript(['--check', '--target', iso.target], iso.env);
    assert.equal(rDup.status, 1);
    assert.match(rDup.stdout, /AMBIGUOUS\(2\)/);
    assert.equal(runScript(['--target', iso.target], iso.env).status, 2);
  } finally {
    iso.cleanup();
  }
});

test('in-place upgrade from legacy A17d dead expression preserves .pristine-cf backup', () => {
  const iso = setupIsolatedEnv();
  try {
    const a17d = EDITS.find((e) => e.id === 'A17d');
    const legacy = patchSource(makePristineClientFixture()).output.replace(a17d.to, a17d.legacyTo);
    const sentinel = '/* ORIGINAL_CF_BACKUP */\n';
    fs.writeFileSync(iso.target, legacy, 'utf8');
    fs.writeFileSync(iso.pristine, sentinel, 'utf8');

    const chk = runScript(['--check', '--target', iso.target], iso.env);
    assert.equal(chk.status, 1);
    assert.match(chk.stdout, /A17d\s+LEGACY/);
    assert.equal(inspectSource(legacy).allPatched, false);

    const up = runScript(['--target', iso.target], iso.env);
    assert.equal(up.status, 0, up.stderr);
    assert.match(up.stdout, /UPGRADED/);
    assert.equal(fs.readFileSync(iso.pristine, 'utf8'), sentinel);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 0);
    assert.doesNotMatch(fs.readFileSync(iso.target, 'utf8'), /previous\?\.updatedAt\?\?Date\.now\(\)/);
  } finally {
    iso.cleanup();
  }
});

test('CLI guards, CRLF preservation, symlink/mode preservation, binary-safe revert, and symlink invocation', () => {
  const iso = setupIsolatedEnv();
  try {
    const pristine = makePristineClientFixture();
    fs.writeFileSync(iso.target, pristine, 'utf8');

    // Fail-closed CLI arg validation
    assert.equal(runScript(['--check', '--revert', '--target', iso.target], iso.env).status, 1);
    assert.equal(runScript(['--target'], iso.env).status, 1);
    assert.equal(runScript(['--dsh-root'], iso.env).status, 1);
    assert.equal(runScript(['--target', iso.target, '--dsh-root', iso.dshRoot], iso.env).status, 1);
    assert.equal(runScript(['--target', iso.target, '--target', iso.target], iso.env).status, 1);
    assert.equal(runScript(['--unknown', '--target', iso.target], iso.env).status, 1);
    assert.equal(runScript(['--check', '--target', iso.tmp], iso.env).status, 1);
    assert.equal(fs.readFileSync(iso.target, 'utf8'), pristine);

    // CRLF preservation
    fs.writeFileSync(iso.target, pristine.replace(/\n/g, '\r\n'), 'utf8');
    assert.equal(runScript(['--target', iso.target], iso.env).status, 0);
    const crlfOut = fs.readFileSync(iso.target, 'utf8');
    assert.ok(crlfOut.includes('\r\n'));
    assert.equal(crlfOut.replace(/\r\n/g, '').includes('\n'), false);
    assert.equal(runScript(['--check', '--target', iso.target], iso.env).status, 0);

    // Symlink target + 0640 mode preservation + symlink script invocation
    const realFile = path.join(iso.tmp, 'real-client.js');
    const linkFile = path.join(iso.tmp, 'link-client.js');
    const scriptLink = path.join(iso.tmp, 'apply-cf-link.mjs');
    fs.writeFileSync(realFile, pristine, { encoding: 'utf8', mode: 0o640 });
    fs.symlinkSync(realFile, linkFile);
    fs.symlinkSync(RC3_SCRIPT, scriptLink);
    const app = runScript(['--target', linkFile], iso.env, scriptLink);
    assert.equal(app.status, 0, app.stderr);
    assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true);
    assert.equal(fs.statSync(realFile).mode & 0o777, 0o640);
    assert.equal(runScript(['--check', '--target', realFile], iso.env, scriptLink).status, 0);

    // Binary-safe --revert & differing backup warning
    const rawBackup = Buffer.from([0x2f, 0x2f, 0x20, 0xff, 0xfe, 0x0a]);
    fs.writeFileSync(realFile + '.pristine-cf', rawBackup);
    assert.equal(runScript(['--revert', '--target', realFile], iso.env).status, 0);
    assert.equal(fs.readFileSync(realFile).equals(rawBackup), true);

    fs.writeFileSync(realFile, pristine, 'utf8');
    const warnApp = runScript(['--target', realFile], iso.env);
    assert.equal(warnApp.status, 0);
    assert.match(warnApp.stderr, /existing backup differs/);
    assert.equal(fs.readFileSync(realFile + '.pristine-cf').equals(rawBackup), true);
  } finally {
    iso.cleanup();
  }
});
