#!/usr/bin/env node
/**
 * apply-shell-gc-0.4.32.mjs — @linxin666/dsh-win-bash@0.4.32 闲置 shell 回收（B13 真 v2）
 *
 * 背景（Issue #18 / B13）：
 *   ShellRegistry 按 agent 对象建持久 bash shell，上游仅挂 agent/disposed 与卸载清理，
 *   子代理正常结束不会销毁 agent 对象，shell 会长期驻留（实测 19 组 / 522 MB / 最老 27.8 h）。
 *
 * 本版修复（基于真 v2 设计迁回 0.4.32 pooled-runtime 形状）：
 *   1) 租约提前至 await this.ensure(...) 之前（使用惰性 this.activeRuns Map，避免未核验的
 *      类字段初始化锚点），确保等待 ensure 期间不会被其他 owner 的 sweepIdle 误杀。
 *   2) sweepIdle(keep) 同步逐个核对身份/租约/gcUncertain/闲置时长并在 await terminate 前删除
 *      映射，消除「先收集 victims 再循环 delete + await terminate」的 TOCTOU 误杀窗口。
 *   3) runSerialized() 在 frame.outcome !== void 0 后立即置 commandFinished = true；若此前
 *      I/O 失败且 shell 未退出，置粘性 shell.gcUncertain = true 避免误杀未知态在跑命令。
 *   4) DSH_WIN_BASH_IDLE_MS 仅接受有限正数，否则回退 1800000 ms（30 分钟），防 -1/0/NaN 误杀。
 *   5) 严格结构化 --check：同时统计 to/legacyTo/from（兼容 LF/CRLF），拦截 marker-only 假绿、
 *      CONFLICT 并存、AMBIGUOUS*(n) 与旧版 0.4.32（支持原地升级且不覆盖 .pristine-shell-gc）。
 *   6) CLI 与文件安全：支持 --target <file>（互斥参数/重复/缺参/未知/目录 fail-closed），
 *      严格 UTF-8 解码且保留 BOM，不改写无关行尾，lstatSync 拒绝非常规备份路径，仅在 4/4 PENDING
 *      时创建备份；采用 openSync(O_EXCL) + renameSync 原子替换，自动断开 pnpm 硬链接防止污染缓存。
 *
 * 用法：
 *   node apply-shell-gc-0.4.32.mjs [--target <file>]
 *   node apply-shell-gc-0.4.32.mjs --check [--target <file>]
 *   node apply-shell-gc-0.4.32.mjs --revert [--target <file>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LEGACY_SWEEP_0432 = `\t/**
\t * Reclaim shells no command has used for DSH_WIN_BASH_IDLE_MS (default 30 min).
\t *
\t * The registry keys shells by the calling agent and releases them only on
\t * \`agent/disposed\`, which Cordis emits when the owning FIBER is disposed —
\t * a subagent that simply finishes never triggers it, so its shell outlives the
\t * work for hours (measured: 19 shells / 522 MB, oldest 27.8 h; upstream 0.4.19
\t * still ships no idle reclamation). Sweeping on ensure() bounds that leak without
\t * changing ownership semantics: the calling owner's shell is never touched, and
\t * a reclaimed shell costs one bash restart the next time its session needs it.
\t *
\t * B13 active-run lease v2: a shell with an in-flight command (activeRuns > 0) is
\t * never a victim. Idleness is measured from the last completed command, so a
\t * command that outlives DSH_WIN_BASH_IDLE_MS would otherwise be killed mid-run by
\t * another owner's sweep.
\t *
\t * @param keep - the owner whose shell must survive this sweep.
\t */
\tasync sweepIdle(keep) {
\t\tif (this.shells.size === 0) return;
\t\tconst idleMs = Number(process.env.DSH_WIN_BASH_IDLE_MS || 1800000) || 1800000;
\t\tconst now = this.now();
\t\tconst victims = [];
\t\tfor (const [owner, shell] of [...this.shells]) {
\t\t\tif (owner === keep) continue;
\t\t\tif (shell.exited) { victims.push(owner); continue; }
\t\t\tif (typeof shell.activeRuns === "number" && shell.activeRuns > 0) continue;
\t\t\tconst last = typeof shell.lastUsedAt === "number" ? shell.lastUsedAt : now;
\t\t\tif (now - last >= idleMs) victims.push(owner);
\t\t}
\t\tif (victims.length === 0) return;
\t\tfor (const owner of victims) {
\t\t\tconst shell = this.shells.get(owner);
\t\t\tthis.shells.delete(owner);
\t\t\tif (shell !== void 0) await terminate(shell, "idle reclamation");
\t\t}
\t\tthis.ctx?.logger?.debug?.(\`win-bash: reclaimed \${victims.length} idle shell(s)\`);
\t}`;

export const EDITS = [
  {
    id: 'B13-record',
    marker: 'B13 active-run lease v2',
    from: [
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
    ].join('\n'),
    legacyTo: [
      '\t\tconst shell = {',
      '\t\t\thandle,',
      '\t\t\ttemp,',
      '\t\t\texited: false,',
      '\t\t\tcursor: {',
      '\t\t\t\tstdout: 0,',
      '\t\t\t\tstderr: 0',
      '\t\t\t},',
      '\t\t\texitCode: null,',
      '\t\t\tlastUsedAt: this.now(),',
      '\t\t\t/* B13 active-run lease v2: in-flight command count */',
      '\t\t\tactiveRuns: 0',
      '\t\t};',
    ].join('\n'),
    to: [
      '\t\tconst shell = {',
      '\t\t\thandle,',
      '\t\t\ttemp,',
      '\t\t\texited: false,',
      '\t\t\tcursor: {',
      '\t\t\t\tstdout: 0,',
      '\t\t\t\tstderr: 0',
      '\t\t\t},',
      '\t\t\texitCode: null,',
      '\t\t\t/* B13 active-run lease v2: initial activity timestamp */',
      '\t\t\tlastUsedAt: this.now()',
      '\t\t};',
    ].join('\n'),
  },
  {
    id: 'B13-run-entry',
    marker: 'B13 active-run lease v2',
    from: [
      '\tasync runSerialized(owner, runtime, cwd, command, budget) {',
      '\t\tconst shell = await this.ensure(owner, runtime, cwd, budget.signal);',
      '\t\tconst marker = markerFor(randomUUID());',
    ].join('\n'),
    legacyTo: [
      '\tasync runSerialized(owner, runtime, cwd, command, budget) {',
      '\t\tconst shell = await this.ensure(owner, runtime, cwd, budget.signal);',
      '\t\t/* B13 active-run lease v2: held for the whole command, released in the finally below */',
      '\t\tshell.activeRuns = (typeof shell.activeRuns === "number" ? shell.activeRuns : 0) + 1;',
      '\t\ttry {',
      '\t\tconst marker = markerFor(randomUUID());',
    ].join('\n'),
    to: [
      '\tasync runSerialized(owner, runtime, cwd, command, budget) {',
      '\t\t/* B13 active-run lease v2 (0.4.32): acquire before ensure() can yield to another owner */',
      '\t\tconst activeRuns = this.activeRuns ?? (this.activeRuns = new Map());',
      '\t\tactiveRuns.set(owner, (activeRuns.get(owner) ?? 0) + 1);',
      '\t\tlet shell;',
      '\t\tlet commandFinished = false;',
      '\t\ttry {',
      '\t\tshell = await this.ensure(owner, runtime, cwd, budget.signal);',
      '\t\tconst marker = markerFor(randomUUID());',
    ].join('\n'),
  },
  {
    id: 'B13-outcome',
    marker: 'commandFinished = true',
    from: [
      '\t\t\tif (frame.outcome !== void 0) {',
      '\t\t\t\tconst result = complete(frame.outcome, stdout, stderr, budget);',
      '\t\t\t\tresume();',
      '\t\t\t\treturn result;',
      '\t\t\t}',
    ].join('\n'),
    legacyTo: [
      '\t\t\tif (frame.outcome !== void 0) {',
      '\t\t\t\tconst result = complete(frame.outcome, stdout, stderr, budget);',
      '\t\t\t\tresume();',
      '\t\t\t\t/* Recheck identity and active leases after every asynchronous termination */',
      '\t\t\t\tif (this.shells.get(owner) === shell) shell.lastUsedAt = this.now();',
      '\t\t\t\treturn result;',
      '\t\t\t}',
    ].join('\n'),
    to: [
      '\t\t\tif (frame.outcome !== void 0) {',
      '\t\t\t\tcommandFinished = true;',
      '\t\t\t\tconst result = complete(frame.outcome, stdout, stderr, budget);',
      '\t\t\t\tresume();',
      '\t\t\t\treturn result;',
      '\t\t\t}',
    ].join('\n'),
  },
  {
    id: 'B13-finally-sweep-ensure',
    marker: 'DSH_WIN_BASH_IDLE_MS',
    from: [
      '\t\t\t\tsetTimeout(resolve, POLL_INTERVAL_MS);',
      '\t\t\t});',
      '\t\t}',
      '\t}',
      '\tasync ensure(owner, runtime, cwd, signal) {',
      '\t\tconst existing = this.shells.get(owner);',
    ].join('\n'),
    legacyTo: [
      '\t\t\t\tsetTimeout(resolve, POLL_INTERVAL_MS);',
      '\t\t\t});',
      '\t\t}',
      '\t\t} finally {',
      '\t\t\t/* B13 active-run lease v2: release the lease on every exit path, and only',
      '\t\t\t * write lastUsedAt back if this shell record is still the owner\'s current one',
      '\t\t\t * (a reclaimed or replaced shell must not be resurrected by a stale reference). */',
      '\t\t\tif (typeof shell.activeRuns === "number" && shell.activeRuns > 0) shell.activeRuns -= 1;',
      '\t\t\tif (this.shells.get(owner) === shell) shell.lastUsedAt = this.now();',
      '\t\t}',
      '\t}',
      LEGACY_SWEEP_0432,
      '\tasync ensure(owner, runtime, cwd, signal) {',
      '\t\tawait this.sweepIdle(owner);',
      '\t\tconst existing = this.shells.get(owner);',
    ].join('\n'),
    to: [
      '\t\t\t\tsetTimeout(resolve, POLL_INTERVAL_MS);',
      '\t\t\t});',
      '\t\t}',
      '\t\t} catch (error) {',
      '\t\t\t/* B13 active-run lease v2: failed I/O does not prove the command stopped */',
      '\t\t\tif (shell !== void 0 && this.shells.get(owner) === shell && !commandFinished && !shell.exited) shell.gcUncertain = true;',
      '\t\t\tthrow error;',
      '\t\t} finally {',
      '\t\t\tconst remaining = (activeRuns.get(owner) ?? 1) - 1;',
      '\t\t\tif (remaining > 0) activeRuns.set(owner, remaining);',
      '\t\t\telse activeRuns.delete(owner);',
      '\t\t\t/* B13 active-run lease v2: release lease and refresh only if still owner\'s current shell */',
      '\t\t\tif (shell !== void 0 && this.shells.get(owner) === shell) shell.lastUsedAt = this.now();',
      '\t\t}',
      '\t}',
      '\t/**',
      '\t * Reclaim shells no command has used for DSH_WIN_BASH_IDLE_MS (default 30 min).',
      '\t * B13 active-run lease v2 (0.4.32): Recheck identity and active leases after every asynchronous termination.',
      '\t * @param keep - the owner whose shell must survive this sweep.',
      '\t */',
      '\tasync sweepIdle(keep) {',
      '\t\tif (this.shells.size === 0) return;',
      '\t\tconst configured = Number(process.env.DSH_WIN_BASH_IDLE_MS ?? 1800000);',
      '\t\tconst idleMs = Number.isFinite(configured) && configured > 0 ? configured : 1800000;',
      '\t\tlet reclaimed = 0;',
      '\t\tfor (const [owner, shell] of [...this.shells]) {',
      '\t\t\tif (owner === keep || (this.activeRuns?.get(owner) ?? 0) > 0 || this.shells.get(owner) !== shell) continue;',
      '\t\t\tif (shell.gcUncertain && !shell.exited) continue;',
      '\t\t\tconst last = shell.lastUsedAt;',
      '\t\t\tif (!shell.exited && (!Number.isFinite(last) || !(this.now() - last >= idleMs))) continue;',
      '\t\t\t/* Deletion is synchronous with the eligibility check. Never delete a replaced or newly active record. */',
      '\t\t\tthis.shells.delete(owner);',
      '\t\t\ttry {',
      '\t\t\t\tawait terminate(shell, "idle reclamation");',
      '\t\t\t\treclaimed++;',
      '\t\t\t} catch (err) {',
      '\t\t\t\tthis.ctx?.logger?.warn?.(`win-bash: idle reclamation terminate failed: ${err?.message ?? err}`);',
      '\t\t\t}',
      '\t\t}',
      '\t\tif (reclaimed > 0) this.ctx?.logger?.debug?.(`win-bash: reclaimed ${reclaimed} idle shell(s)`);',
      '\t}',
      '\tasync ensure(owner, runtime, cwd, signal) {',
      '\t\tawait this.sweepIdle(owner);',
      '\t\tconst existing = this.shells.get(owner);',
    ].join('\n'),
  },
];

export function defaultTargetPath(homeDir = os.homedir()) {
  return path.join(
    homeDir,
    '.dsh',
    'profiles',
    'web',
    'node_modules',
    '@linxin666',
    'dsh-win-bash',
    'lib',
    'index.js',
  );
}

export function parseCliArgs(argv) {
  let checkOnly = false;
  let revert = false;
  let target;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--revert') {
      revert = true;
    } else if (arg === '--target') {
      if (target !== undefined) return { error: 'ERROR: --target specified more than once' };
      const value = argv[++i];
      if (!value || value.startsWith('-')) {
        return { error: 'ERROR: --target requires a file path' };
      }
      target = value;
    } else {
      return { error: `ERROR: unknown argument: ${arg}` };
    }
  }

  if (checkOnly && revert) {
    return { error: 'ERROR: --check and --revert cannot be combined' };
  }

  return {
    checkOnly,
    revert,
    target: target ? path.resolve(target) : defaultTargetPath(),
  };
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function countEol(haystack, lfPattern) {
  const lf = countOf(haystack, lfPattern);
  const crlfPattern = lfPattern.replace(/\n/g, '\r\n');
  const crlf = crlfPattern === lfPattern ? 0 : countOf(haystack, crlfPattern);
  return { lf, crlf, total: lf + crlf };
}

export function inspectSource(rawSrc) {
  const results = [];

  for (const edit of EDITS) {
    const toCount = countEol(rawSrc, edit.to);
    const legacyCount = edit.legacyTo ? countEol(rawSrc, edit.legacyTo) : { lf: 0, crlf: 0, total: 0 };
    const fromCount = countEol(rawSrc, edit.from);
    const presentKinds = (toCount.total > 0 ? 1 : 0) + (legacyCount.total > 0 ? 1 : 0) + (fromCount.total > 0 ? 1 : 0);

    if (presentKinds > 1) {
      results.push({ id: edit.id, state: 'CONFLICT' });
      continue;
    }
    if (toCount.total === 1) {
      results.push({ id: edit.id, state: 'PATCHED' });
      continue;
    }
    if (toCount.total > 1) {
      results.push({ id: edit.id, state: `AMBIGUOUS_PATCHED(${toCount.total})` });
      continue;
    }
    if (legacyCount.total === 1) {
      results.push({ id: edit.id, state: 'LEGACY' });
      continue;
    }
    if (legacyCount.total > 1) {
      results.push({ id: edit.id, state: `AMBIGUOUS_LEGACY(${legacyCount.total})` });
      continue;
    }
    if (fromCount.total === 1) {
      results.push({ id: edit.id, state: 'PENDING' });
      continue;
    }
    if (fromCount.total > 1) {
      results.push({ id: edit.id, state: `AMBIGUOUS(${fromCount.total})` });
      continue;
    }
    if (rawSrc.includes(edit.marker)) {
      results.push({ id: edit.id, state: 'MARKER_ONLY' });
      continue;
    }
    results.push({ id: edit.id, state: 'MISSING' });
  }

  return {
    allPatched: results.every((r) => r.state === 'PATCHED'),
    results,
  };
}

export function patchSource(rawSrc) {
  const before = inspectSource(rawSrc);

  if (before.allPatched) {
    return { status: 'already_patched', allPending: false, output: rawSrc, results: before.results };
  }

  const bad = before.results.filter((r) => r.state !== 'PATCHED' && r.state !== 'LEGACY' && r.state !== 'PENDING');
  if (bad.length > 0) {
    return {
      status: 'error',
      exitCode: 2,
      message: `${bad.length} hunk(s) could not be applied — nothing written.`,
      results: before.results,
    };
  }

  const allPending = before.results.every((r) => r.state === 'PENDING');
  const hadLegacy = before.results.some((r) => r.state === 'LEGACY');

  let out = rawSrc;
  const applied = [];
  for (const r of before.results) {
    const edit = EDITS.find((e) => e.id === r.id);
    if (r.state === 'PENDING') {
      const match = countEol(out, edit.from);
      if (match.total !== 1) {
        return {
          status: 'error',
          exitCode: 2,
          message: `sanity: anchor "${edit.id}" changed count during apply (${match.total}) — nothing written.`,
          results: before.results,
        };
      }
      const useCrlf = match.crlf === 1;
      const needle = useCrlf ? edit.from.replace(/\n/g, '\r\n') : edit.from;
      const replacement = useCrlf ? edit.to.replace(/\n/g, '\r\n') : edit.to;
      out = out.replace(needle, () => replacement);
      applied.push({ id: r.id, state: 'APPLIED' });
    } else if (r.state === 'LEGACY') {
      const match = countEol(out, edit.legacyTo);
      if (match.total !== 1) {
        return {
          status: 'error',
          exitCode: 2,
          message: `sanity: legacy anchor "${edit.id}" changed count during upgrade (${match.total}) — nothing written.`,
          results: before.results,
        };
      }
      const useCrlf = match.crlf === 1;
      const needle = useCrlf ? edit.legacyTo.replace(/\n/g, '\r\n') : edit.legacyTo;
      const replacement = useCrlf ? edit.to.replace(/\n/g, '\r\n') : edit.to;
      out = out.replace(needle, () => replacement);
      applied.push({ id: r.id, state: 'UPGRADED' });
    } else {
      applied.push(r);
    }
  }

  const after = inspectSource(out);
  if (!after.allPatched) {
    return {
      status: 'error',
      exitCode: 3,
      message: 'sanity: post-edit check failed — nothing written.',
      results: after.results,
    };
  }

  const status = allPending ? 'applied' : hadLegacy ? 'upgraded' : 'repaired';
  return {
    status,
    allPending,
    output: out,
    results: applied,
  };
}

function inspectBackupPath(pristine) {
  let st;
  try {
    st = fs.lstatSync(pristine);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false };
    return { error: `ERROR: cannot inspect backup ${pristine}: ${err.message}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { error: `ERROR: backup path is not a regular file (refusing symlink/directory/special) -> ${pristine}` };
  }
  return { exists: true };
}

function atomicWriteFileSync(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  let created = false;
  let fd;
  try {
    fd = fs.openSync(tmpPath, flags, mode ?? 0o666);
    created = true;
    try {
      fs.writeFileSync(fd, buf);
    } finally {
      fs.closeSync(fd);
    }
    if (mode !== undefined) {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (created) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure after primary write error
      }
    }
    throw err;
  }
}

function createExclusiveFileSync(filePath, content, mode) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  let created = false;
  let fd;
  try {
    fd = fs.openSync(filePath, flags, mode ?? 0o666);
    created = true;
    try {
      fs.writeFileSync(fd, buf);
    } finally {
      fs.closeSync(fd);
    }
    if (mode !== undefined) {
      fs.chmodSync(filePath, mode);
    }
  } catch (err) {
    if (created) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore cleanup failure after primary write error
      }
    }
    throw err;
  }
}

function resolveTargetFile(targetPath) {
  if (!fs.existsSync(targetPath)) {
    return { error: 'ERROR: target not found -> ' + targetPath };
  }
  const realPath = fs.realpathSync(targetPath);
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    return { error: 'ERROR: target is not a regular file -> ' + targetPath };
  }
  return { realPath, mode: stat.mode & 0o777, nlink: stat.nlink, pristine: realPath + '.pristine-shell-gc' };
}

function main(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.error) {
    console.error(parsed.error);
    return 1;
  }

  const resolved = resolveTargetFile(parsed.target);
  if (resolved.error) {
    console.error(resolved.error);
    return 1;
  }
  const { realPath, mode, nlink, pristine } = resolved;

  if (parsed.revert) {
    const bak = inspectBackupPath(pristine);
    if (bak.error) {
      console.error(bak.error);
      return 1;
    }
    if (!bak.exists) {
      console.error('ERROR: no pristine backup at ' + pristine + ' — refusing to revert; nothing written');
      return 1;
    }
    const backupBytes = fs.readFileSync(pristine);
    atomicWriteFileSync(realPath, backupBytes, mode);
    if (nlink > 1) {
      console.log(`INFO: target had ${nlink} hard links; atomic rename broke the link so other linked copies (e.g. pnpm store) remain untouched.`);
    }
    console.log('REVERTED from ' + pristine);
    return 0;
  }

  const rawBuf = fs.readFileSync(realPath);
  let rawSrc;
  try {
    rawSrc = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBuf);
  } catch (err) {
    console.error(`ERROR: target is not valid UTF-8 (${err.message}) -> ${realPath}`);
    return 1;
  }

  if (parsed.checkOnly) {
    const inspection = inspectSource(rawSrc);
    for (const r of inspection.results) console.log(`  ${r.id.padEnd(25)} ${r.state}`);
    const patched = inspection.results.filter((r) => r.state === 'PATCHED').length;
    console.log(
      inspection.allPatched
        ? `ALL PATCHED (${patched}/${inspection.results.length})`
        : `NOT FULLY PATCHED: ${patched}/${inspection.results.length} in place, ${inspection.results.length - patched} pending (dry-run: nothing written)`,
    );
    return inspection.allPatched ? 0 : 1;
  }

  const result = patchSource(rawSrc);
  for (const r of result.results) console.log(`  ${r.id.padEnd(25)} ${r.state}`);

  if (result.status === 'already_patched') {
    console.log(`ALREADY_PATCHED (${result.results.length}/${result.results.length}) -> ${realPath}`);
    return 0;
  }
  if (result.status === 'error') {
    console.error('\n' + result.message);
    return result.exitCode;
  }

  const bak = inspectBackupPath(pristine);
  let backupNote;
  if (result.allPending) {
    if (bak.error) {
      console.error(bak.error);
      return 1;
    }
    if (!bak.exists) {
      createExclusiveFileSync(pristine, rawBuf, mode);
      backupNote = 'pristine -> ' + pristine;
    } else {
      if (!fs.readFileSync(pristine).equals(rawBuf)) {
        console.warn('WARN: existing backup differs from current target; preserving backup -> ' + pristine);
      }
      backupNote = 'pristine backup preserved -> ' + pristine;
    }
  } else if (bak.error) {
    console.warn(`WARN: ${bak.error}; leaving backup untouched`);
    backupNote = 'pristine backup untouched (inspection error) -> ' + pristine;
  } else if (bak.exists) {
    backupNote = 'pristine backup preserved -> ' + pristine;
  } else {
    console.warn('WARN: target was not pristine; skipping backup creation -> ' + pristine);
    backupNote = 'pristine backup NOT created (target was not pristine) -> ' + pristine;
  }

  atomicWriteFileSync(realPath, result.output, mode);
  if (nlink > 1) {
    console.log(`INFO: target had ${nlink} hard links; atomic rename broke the link so other linked copies (e.g. pnpm store) remain untouched.`);
  }
  if (result.status === 'upgraded') {
    console.log('\nUPGRADED ' + realPath);
  } else if (result.status === 'repaired') {
    console.log('\nREPAIRED ' + realPath);
  } else {
    console.log('\nWRITTEN ' + realPath);
  }
  console.log(backupNote);
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exit(main());
}
