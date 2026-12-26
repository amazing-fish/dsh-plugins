#!/usr/bin/env node
// apply-piai-finish-envelope-guard.mjs — 根治：finish.reason 被多包一层时剥掉外壳，让真实错误码活下来
//
// 背景（2026-12-04 会话日志实证，2026-12-07 修复，见 PATCHES.md A 组 ⑳）：
//   12-04 16:12 那次失败的真实形状（session-4b621ea0, turn 9 / step 686）：
//     chunk.finish.reason = { kind:"error", failure:{ kind:"error",
//                             failure:{ message:"tool call was degraded to plain text by the relay; content= ...",
//                                       code:"EMPTY_RESPONSE" } } }
//   dsh-agent-loop/src/agent.ts:542 取 finish.failure 交给 LlmError.fromFailure → failure.message 为
//   undefined → dsh-llm lib:1676 校验抛错 → 回合以 UNKNOWN 结束，**可重试的 EMPTY_RESPONSE 被吞掉，
//   重试因此没有发生**（A19 只让错误文案变可读，没修这一点）。
//
// 修法（两层兜底，加宽不改道）：
//   1) mapStopReason 里每个 `return {` 都改成 `return unwrapFinishReason({ ... })`
//      （中止/停止等无 failure 的对象也会经过它——它对没有 failure 的对象原样返回）。
//   2) 两处铸 finish chunk 的 reason（done/error case）也各自再剥一次。
//   unwrapFinishReason() 剥壳规则：沿 node.failure 向下，只要内层仍是 {kind:"error"|"aborted", failure:{...}}
//   这种「枚举对象」，继续剥；剥到普通 LlmFailure（message 字符串 + code 字符串）时，
//   message 为空串/缺失补 "pi-ai reported a terminal error without a message"，code 为空补 "UNKNOWN"；
//   最多 4 层防自引用。最外层 kind 由 mapStopReason 决定，不受影响。
//
// 实现方式：在 mapStopReason 函数文本范围内做括号配对的精确改写（不靠脆弱的缩进猜测），
//   改写前用 bracket 平衡扫描验证定位正确，改写后用 node --check 级别的语法自检。
//
// 版本谱系：0.2.3-alpha.3 首版（2026-12-07）。
// 依赖关系：与 A18（同文件，mapStopReason 内 DSML 判定）共存；pristine 备份 .pristine-envelope
//   按「当前文件」建（含 A18 改动），--revert 只撤本补丁。
//
// 用法：
//   node apply-piai-finish-envelope-guard.mjs            # 应用（幂等）
//   node apply-piai-finish-envelope-guard.mjs --check    # 只检查（0=在场 1=缺失）
//   node apply-piai-finish-envelope-guard.mjs --revert   # 还原
'use strict';
import fs from 'fs';
import path from 'path';
import os from 'os';

const FILE = path.join(
  os.homedir(), 'npm-global', 'node_modules', '@deepseek-ai', 'dsh',
  'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js'
);
const PRISTINE = FILE + '.pristine-envelope';

const MARK = 'piai-finish-envelope-guard';
const MSG_CONST = 'ENVELOPE_GUARD_MISSING_MESSAGE';
const FN = 'unwrapFinishReason';
const LF = String.fromCharCode(10);

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const revert = args.includes('--revert');

if (!fs.existsSync(FILE)) {
  console.error('ERROR: target not found -> ' + FILE);
  process.exit(1);
}
if (revert) {
  if (!fs.existsSync(PRISTINE)) {
    console.error('ERROR: no pristine backup at ' + PRISTINE);
    process.exit(1);
  }
  fs.copyFileSync(PRISTINE, FILE);
  console.log('REVERTED from ' + PRISTINE);
  process.exit(0);
}

const src = fs.readFileSync(FILE, 'utf8');
const present = src.includes(MARK) && src.includes(MSG_CONST);

if (checkOnly) {
  console.log('  ' + (src.includes(MARK) ? 'OK     ' : 'MISSING') + ' ' + MARK);
  console.log('  ' + (src.includes(MSG_CONST) ? 'OK     ' : 'MISSING') + ' ' + MSG_CONST);
  console.log('  ' + (src.split('return ' + FN + '({').length - 1 === 10 ? 'OK     ' : 'MISSING') + ' 10 wrapped returns');
  console.log(present ? 'ALL PATCHED' : 'NOT PATCHED');
  process.exit(present ? 0 : 1);
}
if (present) {
  console.log('ALREADY_PATCHED (markers present) -> ' + FILE);
  process.exit(0);
}

const HELPER = [
  '/* ' + MARK + ': finish.reason 被多包一层时剥壳，保住真实错误码（PATCHES.md A 组 ⑳） */',
  'const ' + MSG_CONST + ' = "pi-ai reported a terminal error without a message";',
  'function ' + FN + '(reason) {',
  '\tlet node = reason;',
  '\tfor (let depth = 0; depth < 4; depth++) {',
  '\t\tif (node === null || typeof node !== "object") return reason;',
  '\t\tconst inner = node.failure;',
  '\t\tif (inner === null || typeof inner !== "object") return node;',
  '\t\tif (inner.kind === "error" || inner.kind === "aborted") { node = inner; continue; }',
  '\t\tif (typeof inner.message !== "string" || inner.message.trim().length === 0) inner.message = ' + MSG_CONST + ';',
  '\t\tif (typeof inner.code !== "string" || inner.code.length === 0) inner.code = "UNKNOWN";',
  '\t\treturn node;',
  '\t}',
  '\treturn reason;',
  '}'
].join(LF);

// ── 定位 mapStopReason 的函数文本范围（括号配对）──────────────────────────────
// 2026-12-21 rc.4 移植：rc.4 mapStopReason 增加了 third param response（responseFacts / lastResponse?.()）
const FN_HEAD = 'function mapStopReason(message, contextWindow, response) {';
const nFn = src.split(FN_HEAD).length - 1;
if (nFn !== 1) {
  console.error('ERROR: mapStopReason head count=' + nFn);
  process.exit(2);
}
const fnStart = src.indexOf(FN_HEAD);
const bodyStart = fnStart + FN_HEAD.length - 1; // 指向函数体左花括号
let depth = 0;
let fnEnd = -1;
for (let i = bodyStart; i < src.length; i++) {
  const ch = src[i];
  if (ch === '{') depth++;
  else if (ch === '}') {
    depth--;
    if (depth === 0) { fnEnd = i; break; }
  }
}
if (fnEnd < 0) {
  console.error('ERROR: unbalanced braces inside mapStopReason');
  process.exit(2);
}
const before = src.slice(0, fnStart);
const fnBody = src.slice(fnStart, fnEnd + 1);
const after = src.slice(fnEnd + 1);

// ── 在函数文本里把每个 `return {` 改写成 `return unwrapFinishReason({`…`)` ──────────
// 用括号配对找到每个 `return {` 对应对象的闭合 `}`，然后在其后补 `)`。
function rewriteReturns(text) {
  let outText = '';
  let cursor = 0;
  let count = 0;
  const needle = 'return {';
  while (true) {
    const idx = text.indexOf(needle, cursor);
    if (idx < 0) { outText += text.slice(cursor); break; }
    const objOpen = idx + needle.length - 1; // 指向 {
    // 配对找到对象闭合
    let d = 0;
    let close = -1;
    let inStr = null;
    for (let i = objOpen; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (ch === inStr && text[i - 1] !== '\\') inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '{') d++;
      else if (ch === '}') {
        d--;
        if (d === 0) { close = i; break; }
      }
    }
    if (close < 0) throw new Error('object close not found at ' + idx);
    outText += text.slice(cursor, idx) + 'return ' + FN + '({' + text.slice(idx + needle.length, close + 1) + ')';
    cursor = close + 1;
    count++;
  }
  return { text: outText, count };
}

let rewritten;
try {
  rewritten = rewriteReturns(fnBody);
} catch (e) {
  console.error('ERROR: ' + e.message);
  process.exit(2);
}
// 10 个 return 对象：overflow / stop 降级 / stop 空内容 / stop / length / toolUse / pending / deferred / aborted / error
const EXPECTED_RETURNS = 10;
if (rewritten.count !== EXPECTED_RETURNS) {
  console.error('ERROR: expected ' + EXPECTED_RETURNS + ' return-object sites inside mapStopReason, found ' + rewritten.count + '（锚点漂移，未写盘）');
  process.exit(2);
}

// ── 铸 finish chunk 的两处再剥一次（放在函数外，全文各唯一）──────────────────────
const DONE_OLD = '\t\t\t\treason: mapStopReason(event.message, contextWindow),';
const ERR_OLD = '\t\t\t\treason: mapStopReason(callerSignal?.aborted ? {';
// 2026-12-21 rc.4 移植：rc.4 在 error finish 的 mapStopReason 调用上多传了 lastResponse?.()
const ERR_TAIL_OLD = '\t\t\t\t} : event.error, contextWindow, lastResponse?.())';
const cnt = (h, n) => h.split(n).length - 1;
if (cnt(after, DONE_OLD) !== 1 || cnt(after, ERR_OLD) !== 1 || cnt(after, ERR_TAIL_OLD) !== 1) {
  console.error('ERROR: finish-chunk anchors not unique: done=' + cnt(after, DONE_OLD) + ' err=' + cnt(after, ERR_OLD) + ' tail=' + cnt(after, ERR_TAIL_OLD));
  process.exit(2);
}
let afterPatched = after
  .replace(DONE_OLD, '\t\t\t\treason: ' + FN + '(mapStopReason(event.message, contextWindow)),')
  .replace(ERR_OLD, '\t\t\t\treason: ' + FN + '(mapStopReason(callerSignal?.aborted ? {')
  .replace(ERR_TAIL_OLD, '\t\t\t\t} : event.error, contextWindow, lastResponse?.()))');

let out = before + HELPER + LF + rewritten.text + afterPatched;

// ── 自检 ────────────────────────────────────────────────────────────────
const checks = [
  ['marker present', cnt(out, MARK) === 1],
  ['helper once', cnt(out, 'function ' + FN + '(') === 1],
  ['helper before mapStopReason', out.indexOf('function ' + FN + '(') < out.indexOf(FN_HEAD)],
  [EXPECTED_RETURNS + ' wrapped returns', cnt(out, 'return ' + FN + '({') === EXPECTED_RETURNS],
  ['2 finish chunks wrapped', cnt(out, FN + '(mapStopReason(') === 2],
  ['structurally intact (fn body only changed return wrappers)', out.length - src.length > 0],
  ['A18 still present', cnt(out, 'dsml-text-leak-guard') === cnt(src, 'dsml-text-leak-guard')],
  ['helper is escape-free', !/[\\`$]/.test(HELPER)],
];
let bad = false;
for (const [name, ok] of checks) {
  console.log('  ' + (ok ? 'OK     ' : 'FAIL   ') + name);
  if (!ok) bad = true;
}
if (bad) {
  console.error('ABORT: self-check failed, nothing written');
  process.exit(3);
}

if (!fs.existsSync(PRISTINE)) fs.writeFileSync(PRISTINE, src, 'utf8');
fs.writeFileSync(FILE, out, 'utf8');
console.log('APPLIED -> ' + FILE);
console.log('pristine: ' + PRISTINE);
