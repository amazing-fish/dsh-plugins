#!/usr/bin/env node
// apply-llm-adapterfailure-envelope-guard.mjs — A⑳ 的第二半：dsh-llm 的 adapterFailureChunk 路径也剥壳
//
// 背景（2026-12-08 补充，见 PATCHES.md A 组 ㉑）：
//   A⑳ 只改了 dsh-llm-pi-ai 的 mapStopReason / 铸 finish chunk 两点。但 dsh-llm 自身还有第三条
//   产 finish 的路径：
//     function adapterFailureChunk(error, signal) {
//       const failure = normalizeLlmFailure(error);        // ← 这里
//       return { type: "finish", reason: { kind: "error", failure } };
//     }
//   normalizeLlmFailure → failureSnapshot(value) 要求 value.message / value.code 都是非空字符串，
//   否则返回 void 0，最终回落 { message: errorMessage(error), code: harnessErrorCode(error) }：
//     - 若 error 是 HarnessError 但 message 被包成一层壳 → errorMessage 取到 "LlmError received a
//       failure without a usable message …"（A19 的兜底文案），代码仍是 UNKNOWN；
//     - 若 error 不是 HarnessError → 直接 "LLM adapter failed" + UNKNOWN。
//   两种情况都让可重试码 EMPTY_RESPONSE 被吞掉，重试不发生。
//
// 修法：normalizeLlmFailure 在 carried 为 undefined 时，尝试沿 error.failure / error.cause 往下
//   找第一个满足 failureSnapshot 校验的对象（即真正的 LlmFailure），找到就用它。
//   找不到才回落原逻辑——行为加宽不改道。
//
// 版本谱系：0.2.3-alpha.3 首版（2026-12-08）。
//
// 用法：
//   node apply-llm-adapterfailure-envelope-guard.mjs            # 应用（幂等）
//   node apply-llm-adapterfailure-envelope-guard.mjs --check    # 只检查（0=在场 1=缺失）
//   node apply-llm-adapterfailure-envelope-guard.mjs --revert   # 还原
'use strict';
import fs from 'fs';
import path from 'path';
import os from 'os';

const FILE = path.join(
  os.homedir(), 'npm-global', 'node_modules', '@deepseek-ai', 'dsh',
  'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js'
);
const PRISTINE = FILE + '.pristine-adapterfailure';

const MARK = 'llm-adapterfailure-envelope-guard';
const FN = 'unwrapAdapterFailure';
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
const present = src.includes(MARK);

if (checkOnly) {
  console.log('  ' + (present ? 'OK     ' : 'MISSING') + ' ' + MARK);
  console.log('  ' + (src.includes('function ' + FN + '(') ? 'OK     ' : 'MISSING') + ' helper ' + FN);
  console.log(present ? 'ALL PATCHED' : 'NOT PATCHED');
  process.exit(present ? 0 : 1);
}
if (present) {
  console.log('ALREADY_PATCHED (markers present) -> ' + FILE);
  process.exit(0);
}

const HELPER = [
  '/* ' + MARK + ': adapterFailureChunk 路径也剥壳，保住可重试错误码（PATCHES.md A 组 ㉑） */',
  'function ' + FN + '(error) {',
  '\tconst seen = new Set();',
  '\tlet node = error;',
  '\tfor (let depth = 0; depth < 5; depth++) {',
  '\t\tif (node === null || typeof node !== "object" || seen.has(node)) return void 0;',
  '\t\tseen.add(node);',
  '\t\tlet snapshot;',
  '\t\ttry { snapshot = failureSnapshot(node.failure); } catch (_sdkFailureGetter) { snapshot = void 0; }',
  '\t\tif (snapshot !== void 0) return snapshot;',
  '\t\tlet cause;',
  '\t\ttry { cause = node.cause; } catch (_sdkCauseGetter) { cause = void 0; }',
  '\t\tnode = cause;',
  '\t}',
  '\treturn void 0;',
  '}'
].join(LF);

// 锚点：normalizeLlmFailure 的 carried 判定行
const ANCHOR_OLD = '\tconst carried = ownFailureSnapshot(error);';
const ANCHOR_NEW = '\tconst carried = ownFailureSnapshot(error) ?? unwrapAdapterFailure(error);';

// helper 插在 normalizeLlmFailure 的 JSDoc 之前
const DOC_ANCHOR = '/**\n* Detach serializable provider facts from a value thrown by an adapter.';

const cnt = (h, n) => h.split(n).length - 1;
const problems = [];
if (cnt(src, ANCHOR_OLD) !== 1) problems.push('anchor (carried) count=' + cnt(src, ANCHOR_OLD));
if (cnt(src, DOC_ANCHOR) !== 1) problems.push('doc anchor count=' + cnt(src, DOC_ANCHOR));
if (problems.length) {
  console.error('ERROR: ' + problems.join('; '));
  process.exit(2);
}

let out = src;
out = out.replace(DOC_ANCHOR, HELPER + LF + DOC_ANCHOR);
out = out.replace(ANCHOR_OLD, ANCHOR_NEW);

const checks = [
  ['marker present', cnt(out, MARK) === 1],
  ['helper once', cnt(out, 'function ' + FN + '(') === 1],
  ['call site once', cnt(out, '?? ' + FN + '(error)') === 1],
  ['failureSnapshot still used', cnt(out, 'function failureSnapshot(') === 1],
  ['size grew', out.length > src.length],
  ['A19 still present', cnt(out, 'llmerror-empty-message-guard') === cnt(src, 'llmerror-empty-message-guard')],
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
