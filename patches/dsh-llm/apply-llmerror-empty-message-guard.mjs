#!/usr/bin/env node
// apply-llmerror-empty-message-guard.mjs — 兜底：流式失败被包错一层、message 为空时，LlmError 构造器直接抛校验错
//
// 背景（2026-12-04 会话日志实证，见 PATCHES.md A 组 ⑲）：
//   2026-12-04 16:17 当前会话 turn 9 / step 686 结束时报「本轮运行失败 LlmError message must be
//   a non-empty string」，会话日志 session-4b621ea0 的 assistant/attempt(seq 4840) 里能看到真相：
//     chunk.finish.reason = { kind:"error",
//                             failure:{ kind:"error",
//                                       failure:{ message:"tool call was degraded to plain text by
//                                                 the relay; content= </invoke> </calls>",
//                                                 code:"EMPTY_RESPONSE" } } }
//   —— 即 A⑱ 的 degradedToolCallFailure() 已经把 finish 包成「完整 finish 对象」返回，但
//   mapStopReason() 的调用方又把它包了一层 { kind:"error", failure: <那个 finish 对象> }。
//   之后 dsh-agent-loop/src/agent.ts:542 `throw LlmError.fromFailure(finish.failure)` 把
//   `{kind:"error",failure:{...}}` 当成 LlmFailure 交给 LlmError（dsh-llm lib:1698），
//   failure.message 为 undefined → lib:1676 校验抛错 → 回合以 UNKNOWN 码结束，界面只剩
//   「本轮运行失败 / LlmError message must be a non-empty string」，真正的 EMPTY_RESPONSE
//   与「relay 把工具调用降级成正文」这条线索全部丢失，重试也因此没发生。
//
// 修法（只加一条兜底，不改任何既有行为）：
//   LlmError 构造器里第一行校验之前插入「message 不是非空字符串时，从 options/cause 里
//   恢复出可读文案，否则用占位文案」，并打一条 console.warn 留痕。这样：
//     • 正常路径（message 是非空串）行为完全不变；
//     • 被包错一层时，错误文本变成 "LlmError received a failure without a usable message
//       (original: tool call was degraded to plain text by the relay; content= ...)"，
//       用户与后续排查都能直接看到 relay 降级这条原因；
//     • 错误码仍是原样传递（这里仍是 UNKNOWN，因为 code 也是从错误形状里捡的），
//       重试策略不受影响——重试与否由 agent/request-error 的监听器决定，不在本补丁范围。
//
// 版本谱系：0.2.3-alpha.3 首版（2026-12-04，锚点 2/2 命中，零移植）。
// 与 A⑱ 的关系：两文件内容不同（dsh-llm 是独立库），所以本脚本用独立的 pristine 备份
// （index.js.pristine-llmerror），不与 A⑱ 的 .pristine-dsml 共用。
//
// 用法：
//   node apply-llmerror-empty-message-guard.mjs            # 应用（幂等：已含补丁则跳过）
//   node apply-llmerror-empty-message-guard.mjs --check    # 只检查，不写入（0=在场 1=缺失）
//   node apply-llmerror-empty-message-guard.mjs --revert   # 还原（用同目录 .pristine-llmerror 备份）
'use strict';
import fs from 'fs';
import path from 'path';
import os from 'os';

// 目标：dsh core 全局树里的 llm 注册/错误层（A 组，dsh 升级时冲掉）
const FILE = path.join(
  os.homedir(), 'npm-global', 'node_modules', '@deepseek-ai', 'dsh',
  'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js'
);
const PRISTINE = FILE + '.pristine-llmerror';

const MARK = 'llmerror-empty-message-guard';
const MSG_CONST = 'LLMERROR_GUARD_MISSING_MESSAGE';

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
  console.log(present ? 'ALL PATCHED' : 'NOT PATCHED');
  process.exit(present ? 0 : 1);
}

if (present) {
  console.log('ALREADY_PATCHED (markers present) -> ' + FILE);
  process.exit(0);
}

// ── 锚点 1：LlmError 构造器的 message 校验行（全文件唯一）───────────────────────
const ANCHOR_A = '\t\tif (typeof message !== "string" || message.length === 0) throw new Error("LlmError message must be a non-empty string");';
if (src.split(ANCHOR_A).length - 1 !== 1) {
  console.error('ERROR: anchor A not unique/missing (count=' + (src.split(ANCHOR_A).length - 1) + ')');
  process.exit(2);
}

// ── 锚点 2：fromFailure 的实例化行（全文件唯一）────────────────────────────────
const ANCHOR_B = '\t\treturn new LlmError(failure.message, failure.code, {';
if (src.split(ANCHOR_B).length - 1 !== 1) {
  console.error('ERROR: anchor B not unique/missing (count=' + (src.split(ANCHOR_B).length - 1) + ')');
  process.exit(2);
}

// 产物里零反斜杠、零反引号、零 ${：行分隔用 fromCharCode(10)，白空格类用字面空格与 [\t\n]
const LF = String.fromCharCode(10);
const HELPER = [
  '/* llmerror-empty-message-guard: 流式失败被包错一层、message 为空时恢复可读文案（PATCHES.md A 组 ⑲） */',
  'const ' + MSG_CONST + ' = "LlmError received a failure without a usable message (the upstream failure was wrapped twice; original was retryable)";',
  'function llmerrorGuardRecoverMessage(message, options) {',
  '\tif (typeof message === "string" && message.trim().length > 0) return message;',
  '\tlet node = options;',
  '\tfor (let depth = 0; depth < 4 && node !== null && typeof node === "object"; depth++) {',
  '\t\tif (typeof node.message === "string" && node.message.trim().length > 0) return ' + MSG_CONST + ' + " (original: " + node.message.trim() + ")";',
  '\t\tnode = node.failure !== null && typeof node.failure === "object" ? node.failure : node.cause;',
  '\t}',
  '\treturn ' + MSG_CONST + ';',
  '}',
].join(LF);

const PATCH_A = [
  '\t\t/* ' + MARK + ' */',
  '\t\tif (typeof message !== "string" || message.trim().length === 0) {',
  '\t\t\tconst recovered = llmerrorGuardRecoverMessage(message, options);',
  '\t\t\tconsole.warn("[llmerror-empty-message-guard] LlmError got an empty message; recovered: " + recovered.slice(0, 200));',
  '\t\t\tmessage = recovered;',
  '\t\t}',
  ANCHOR_A,
].join(LF);

const PATCH_B = [
  '\t\treturn new LlmError(',
  '\t\t\ttypeof failure?.message === "string" && failure.message.trim().length > 0 ? failure.message : ' + MSG_CONST + ',',
  '\t\t\ttypeof failure?.code === "string" && failure.code.length > 0 ? failure.code : "UNKNOWN",',
  '\t\t\t{',
].join(LF);
const PATCH_B_TAIL = '\t\treturn new LlmError(failure.message, failure.code, {' + LF + '\t\t\t...failure,' + LF + '\t\t\t...options' + LF + '\t\t});';
const NEW_B_TAIL = '\t\t\t\t...failure,' + LF + '\t\t\t\t...options' + LF + '\t\t\t});';

// 锚点 3：LlmError 类声明处 —— helper 必须落到类之外（模块作用域），
// 否则落在构造函数体内：构造器里引用不到它，fromFailure 里也看不到。
const ANCHOR_C = 'var LlmError = class LlmError extends HarnessError {';
if (src.split(ANCHOR_C).length - 1 !== 1) {
  console.error('ERROR: anchor C not unique/missing (count=' + (src.split(ANCHOR_C).length - 1) + ')');
  process.exit(2);
}

let out = src.replace(ANCHOR_A, PATCH_A);
out = out.replace(PATCH_B_TAIL, PATCH_B + NEW_B_TAIL);
out = out.replace(ANCHOR_C, HELPER + LF + ANCHOR_C);

// ── 自检：改动只在预期位置 ───────────────────────────────────────────────────
const instancesOf = (hay, needle) => hay.split(needle).length - 1;
const checks = [
  // 标记出现三处：头部注释块、构造器守卫行、守卫行里的 console.warn 前缀
  ['marker present three times', instancesOf(out, MARK) === 3],
  ['missing-message const used', instancesOf(out, MSG_CONST) === 4],
  ['recover helper present once', instancesOf(out, 'function llmerrorGuardRecoverMessage(') === 1],
  ['guard call site once', instancesOf(out, 'const recovered = llmerrorGuardRecoverMessage(message, options);') === 1],
  ['original validation still there', instancesOf(out, ANCHOR_A) === 1],
  ['fromFailure guarded', instancesOf(out, 'typeof failure?.message === "string" && failure.message.trim().length > 0 ? failure.message : ' + MSG_CONST) === 1],
  ['spread options still there', instancesOf(out, '...options') === instancesOf(src, '...options')],
  ['size grew', out.length > src.length],
  ['tail still present', instancesOf(out, '...failure,' + LF) === instancesOf(src, '...failure,' + LF)],
  ['old unguarded call gone', instancesOf(out, ANCHOR_B) === 0],
  // helper 必须在模块作用域：紧跟在类声明之前，而不是构造函数体内
  ['helper at module scope', instancesOf(out, LF + ANCHOR_C) === 1 && out.indexOf('function llmerrorGuardRecoverMessage(') < out.indexOf(ANCHOR_C)],
];
let bad = false;
for (const [name, ok] of checks) {
  console.log('  ' + (ok ? 'OK     ' : 'FAIL   ') + name);
  if (!ok) bad = true;
}
const emitted = HELPER + LF + PATCH_A;
if (/[\\`$]/.test(emitted)) {
  console.log('  FAIL   emitted text contains backslash, backtick or dollar');
  bad = true;
} else {
  console.log('  OK     emitted text is escape-free');
}
if (bad) {
  console.error('ABORT: self-check failed, nothing written');
  process.exit(3);
}

if (!fs.existsSync(PRISTINE)) fs.writeFileSync(PRISTINE, src, 'utf8');
fs.writeFileSync(FILE, out, 'utf8');
console.log('APPLIED -> ' + FILE);
console.log('pristine: ' + PRISTINE);
