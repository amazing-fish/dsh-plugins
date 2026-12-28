#!/usr/bin/env node
/**
 * apply-conversation-first-rc3.mjs — A⑯+A⑰ 会话优先渲染（rc.3+ 压缩格式适配版）
 *
 * rc.3+ 的 dsh-api-session-controller/lib/client.js 是压缩单行格式（无缩进、模板
 * 字符串用反引号、箭头函数无括号），与 0.2.1-rc.5 的未压缩版逻辑语义一致但格式不同。
 *
 * 加固内容（Issue #31 / A9-rc3）：
 *   1) 移除 A17d 死表达式：updatedAt:previous?.updatedAt??Date.now() -> updatedAt:Date.now()
 *      （在 previous??{...} 右支中 previous 恒为 null/undefined），并支持从旧形态原地升级。
 *   2) 严格结构化 --check：逐项核验精确目标代码 e.to 唯一存在，杜绝 marker-only 假绿；
 *      区分 PATCHED / LEGACY / PENDING / MARKER_ONLY / MISSING / AMBIGUOUS(n)。
 *   3) 实现真正 --revert：从同目录 .pristine-cf 备份按原始字节原子还原；无备份拒绝写入。
 *   4) 支持 --target <file> 与 --dsh-root <dir>（互斥）；fail-closed 参数校验（拒绝
 *      --check --revert、缺参、重复参数、未知参数与目录目标）；保留主导 EOL、文件权限
 *      与软链目标；同目录临时文件原子写盘；写盘前复检全部 5 处目标代码。
 *
 * 用法：
 *   node apply-conversation-first-rc3.mjs [--target <file> | --dsh-root <dir>]
 *   node apply-conversation-first-rc3.mjs --check [--target <file> | --dsh-root <dir>]
 *   node apply-conversation-first-rc3.mjs --revert [--target <file> | --dsh-root <dir>]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const EDITS = [
  {
    id: 'A16',
    marker: 'A16 conversation-first',
    from: 'if(typeof target===`string`&&!this.sessions.has(id)&&!this.summaries.some(summary=>summary.sessionId===id)&&address===void 0)throw new Error(`sessions.retain: unknown session ${id}`);',
    to: 'if(typeof target===`string`&&!this.sessions.has(id)&&!this.summaries.some(summary=>summary.sessionId===id)&&address===void 0){/*A16 conversation-first*/if(!/^session-/.test(id))throw new Error(`sessions.retain: unknown session ${id}`);}',
  },
  {
    id: 'A17a',
    marker: 'A17 conversation-first',
    from: 'const address=this.manager.subagentAddress(id);if(address===void 0)continue;const previous=previousById[id];',
    to: 'const address=this.manager.subagentAddress(id);const previous=previousById[id];/*A17 conversation-first*/if(address===void 0&&previous===void 0&&Object.keys(record.retention.retainedBy).length===0)continue;',
  },
  {
    id: 'A17b',
    marker: 'A17b parentId/origin',
    from: 'parentId:address.parentSessionId,origin:`subagent`,',
    to: '/*A17b parentId/origin*/...(address===void 0?{}:{parentId:address.parentSessionId,origin:`subagent`}),',
  },
  {
    id: 'A17d',
    marker: 'A17d updatedAt',
    from: 'byId[id]={...previous??{id,displayTitle:id,updatedAt:0},',
    legacyTo: 'byId[id]={...previous??{id,displayTitle:id,/*A17d updatedAt*/updatedAt:previous?.updatedAt??Date.now()},',
    to: 'byId[id]={...previous??{id,displayTitle:id,/*A17d updatedAt*/updatedAt:Date.now()},',
  },
  {
    id: 'A17c',
    marker: 'A17c re-project',
    from: 'if(this.list.getSnapshot().byId[id]===void 0&&this.manager.subagentAddress(id)!==void 0)this.projectList();',
    to: '/*A17c re-project*/if(this.list.getSnapshot().byId[id]===void 0)this.projectList();',
  },
];

export function defaultTargetPath(homeDir = os.homedir()) {
  return path.join(
    homeDir,
    'npm-global',
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-api-session-controller',
    'lib',
    'client.js',
  );
}

export function parseCliArgs(argv) {
  let checkOnly = false;
  let revert = false;
  let target;
  let dshRoot;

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
    } else if (arg === '--dsh-root') {
      if (dshRoot !== undefined) return { error: 'ERROR: --dsh-root specified more than once' };
      const value = argv[++i];
      if (!value || value.startsWith('-')) {
        return { error: 'ERROR: --dsh-root requires a directory path' };
      }
      dshRoot = value;
    } else {
      return { error: `ERROR: unknown argument: ${arg}` };
    }
  }

  if (checkOnly && revert) {
    return { error: 'ERROR: --check and --revert cannot be combined' };
  }
  if (target && dshRoot) {
    return { error: 'ERROR: --target and --dsh-root cannot be combined' };
  }

  const resolvedTarget = target
    ? path.resolve(target)
    : dshRoot
      ? path.join(path.resolve(dshRoot), 'node_modules', '@deepseek-ai', 'dsh-api-session-controller', 'lib', 'client.js')
      : defaultTargetPath();

  return { checkOnly, revert, target: resolvedTarget };
}

function normalizeEol(src) {
  const crlfCount = (src.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (src.replace(/\r\n/g, '').match(/\n/g) ?? []).length;
  return {
    eol: crlfCount > lfOnlyCount ? '\r\n' : '\n',
    text: src.replace(/\r\n/g, '\n'),
  };
}

function restoreEol(text, eol) {
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1;
}

export function inspectSource(rawSrc) {
  const { text } = normalizeEol(rawSrc);
  const results = [];

  for (const edit of EDITS) {
    const toCount = countOf(text, edit.to);
    if (toCount === 1) {
      results.push({ id: edit.id, state: 'PATCHED' });
      continue;
    }
    if (toCount > 1) {
      results.push({ id: edit.id, state: `AMBIGUOUS_PATCHED(${toCount})` });
      continue;
    }
    if (edit.legacyTo) {
      const legacyCount = countOf(text, edit.legacyTo);
      if (legacyCount === 1) {
        results.push({ id: edit.id, state: 'LEGACY' });
        continue;
      }
      if (legacyCount > 1) {
        results.push({ id: edit.id, state: `AMBIGUOUS_LEGACY(${legacyCount})` });
        continue;
      }
    }
    const fromCount = countOf(text, edit.from);
    if (fromCount === 1) {
      results.push({ id: edit.id, state: 'PENDING' });
      continue;
    }
    if (fromCount > 1) {
      results.push({ id: edit.id, state: `AMBIGUOUS(${fromCount})` });
      continue;
    }
    if (text.includes(edit.marker)) {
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
  const { eol, text } = normalizeEol(rawSrc);
  const before = inspectSource(rawSrc);

  if (before.allPatched) {
    return { status: 'already_patched', output: rawSrc, results: before.results };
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

  const hadPending = before.results.some((r) => r.state === 'PENDING');
  const hadLegacy = before.results.some((r) => r.state === 'LEGACY');

  let out = text;
  const applied = [];
  for (const r of before.results) {
    const edit = EDITS.find((e) => e.id === r.id);
    if (r.state === 'PENDING') {
      out = out.replace(edit.from, () => edit.to);
      applied.push({ id: r.id, state: 'APPLIED' });
    } else if (r.state === 'LEGACY') {
      out = out.replace(edit.legacyTo, () => edit.to);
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

  return {
    status: hadLegacy && !hadPending ? 'upgraded' : 'applied',
    output: restoreEol(out, eol),
    results: applied,
  };
}

function atomicWriteFileSync(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.tmp.${process.pid}.${Date.now()}`);
  try {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(tmpPath, content, mode === undefined ? undefined : { mode });
    } else {
      fs.writeFileSync(tmpPath, content, mode === undefined ? 'utf8' : { encoding: 'utf8', mode });
    }
    if (mode !== undefined) {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure after primary write error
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
  return { realPath, mode: stat.mode & 0o777, pristine: realPath + '.pristine-cf' };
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
  const { realPath, mode, pristine } = resolved;

  if (parsed.revert) {
    if (!fs.existsSync(pristine)) {
      console.error('ERROR: no pristine backup at ' + pristine + ' — refusing to revert; nothing written');
      return 1;
    }
    const backupBytes = fs.readFileSync(pristine);
    atomicWriteFileSync(realPath, backupBytes, mode);
    console.log('REVERTED from ' + pristine);
    return 0;
  }

  const rawBuf = fs.readFileSync(realPath);
  const rawSrc = rawBuf.toString('utf8');

  if (parsed.checkOnly) {
    const inspection = inspectSource(rawSrc);
    for (const r of inspection.results) console.log(`  ${r.id.padEnd(6)} ${r.state}`);
    const patched = inspection.results.filter((r) => r.state === 'PATCHED').length;
    console.log(
      inspection.allPatched
        ? `ALL PATCHED (${patched}/${inspection.results.length})`
        : `NOT FULLY PATCHED: ${patched}/${inspection.results.length} in place, ${inspection.results.length - patched} pending (dry-run: nothing written)`,
    );
    return inspection.allPatched ? 0 : 1;
  }

  const result = patchSource(rawSrc);
  for (const r of result.results) console.log(`  ${r.id.padEnd(6)} ${r.state}`);

  if (result.status === 'already_patched') {
    console.log(`ALREADY_PATCHED (${result.results.length}/${result.results.length}) -> ${realPath}`);
    return 0;
  }
  if (result.status === 'error') {
    console.error('\n' + result.message);
    return result.exitCode;
  }

  if (result.status === 'applied') {
    if (!fs.existsSync(pristine)) {
      atomicWriteFileSync(pristine, rawBuf, mode);
    } else if (!fs.readFileSync(pristine).equals(rawBuf)) {
      console.warn('WARN: existing backup differs from current target; preserving backup -> ' + pristine);
    }
  }
  atomicWriteFileSync(realPath, result.output, mode);
  if (result.status === 'upgraded') {
    console.log('\nUPGRADED ' + realPath);
    console.log('pristine backup preserved -> ' + pristine);
  } else {
    console.log('\nWRITTEN ' + realPath);
    console.log('pristine -> ' + pristine);
  }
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
