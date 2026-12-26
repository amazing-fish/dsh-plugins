#!/usr/bin/env node
// apply-dsml-text-leak-guard.mjs — 兜底：工具调用标记被网关降级成正文时，识别并报可重试错误
//
// 背景（2026-12-03 排查，见 PATCHES.md A 组 ⑱ 与 看板/reports/dsml_leak_analysis_20261203.html）：
//   ADS 网关（infer-relay-external，provider=ads / model=ads-flash → deepseekv41-flash）偶发在
//   **没有** 输出结构化 tool_calls 的情况下，把模型原生的工具调用标记当普通文本塞进 content，
//   finish_reason=stop。标记里的全角竖线在编码环节被换成 U+FFFD，所以看起来是残片。
//   DSH 侧只看到「一段文本 + stop」，按协议当成「模型说了一句不带工具调用的话」正常收尾：
//   这一轮什么都没做成，界面上像「对话直接结束」。
//   实测 5 次 / 1,869 会话 / 100,619 条 assistant 消息（全部 ads-flash），DSH 侧零错误事件。
//
// 修法（两个函数，均为纯追加/单行扩展，不改变已有判定路径）：
//   A. mapStopReason：新增「残留工具调用标记」判定——content 是纯文本且命中标记特征时，
//      映射为 EMPTY_RESPONSE（可重试错误），错误消息写明根因，让 dsh-llm-retry 按
//      providers.<id>.retryPolicy 重试。EMPTY_RESPONSE 在 DEFAULT_RETRYABLE_CODES 里
//      （dsh-llm lib:356，默认 maxRetries=5）。
//   B. 判断工具调用被降级时**打日志**（console.warn，只打一次摘要，带 model/finish/content 前缀）。
//   判定特征（三条，命中任一）：
//     1) 出现 "DSML" 字样的标签名且前面是 "<" —— 原生标记；U+FFFD 替换版同样命中（只认标签名）
//     2) 出现另一种工具标签（与工具名一起出现的那种，历次会话里偶尔可见）
//     3) 出现参数标签形式（parameter name= 形态；2026-11-18/19/20 实测 6 次）
//   长度护栏：只在 content 全文 ≤ DSML_GUARD_MAX_TEXT(4000 字符) 且**没有任何工具调用块**时才判，
//   避免把「正文里讨论/引用这些标记」的长回答误判成泄漏。boundary 用 (?:^|[^|])——标记名前面
//   是 "|" 说明正文在讲流水线/正则本身，不是标记。
//
// 版本谱系：0.2.3-alpha.3 首版（2026-12-03，锚点 2/2 命中，零移植）。
//
// 用法：
//   node apply-dsml-text-leak-guard.mjs            # 应用（幂等：已含补丁则跳过）
//   node apply-dsml-text-leak-guard.mjs --check    # 只检查，不写入（0=在场 1=缺失）
//   node apply-dsml-text-leak-guard.mjs --revert   # 还原（用同目录 .pristine-dsml 备份）
//   2026-12-26 A18b：只对写入 failure.message 的正文摘要脱敏：先把带定界符的原始标签
//   不可逆改成 [DSML_TAG: 动作 属性]（闭合标签保留 /），再把残留的全角竖线、角括号和
//   替换字符改成安全占位。looksLikeDegradedToolCall、检测正则、返回码与 80 字符输入上限不变。
'use strict';
import fs from 'fs';
import path from 'path';
import os from 'os';

// 目标：dsh core 全局树里的 pi-ai 适配层（A 组，dsh 升级时冲掉）
const FILE = path.join(
  os.homedir(), 'npm-global', 'node_modules', '@deepseek-ai', 'dsh',
  'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js'
);
const PRISTINE = FILE + '.pristine-dsml';

const MARK = 'dsml-text-leak-guard';
const MARK_MSG = 'tool call was degraded to plain text by the relay';
const SANITIZE_MARK = 'dsml-guard-written-summary-sanitized';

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

let src = fs.readFileSync(FILE, 'utf8');
const present = src.includes(MARK) && src.includes(MARK_MSG);
const sanitized = src.includes(SANITIZE_MARK);
const ORIG_MSG_LINE = '\t\t\tmessage: DSML_GUARD_MARK_MSG + "; content=" + text.replace(WS_RE, " ").slice(0, 80),';
const PATCHED_MSG_LINE = '\t\t\tmessage: DSML_GUARD_MARK_MSG + "; content=" + sanitizeDegradedSummary(text.replace(WS_RE, " ").slice(0, 80)),';
// 只对已通过原检测器的文本做“拼装前”脱敏；不修改检测条件本身。
const SUMMARY_FN = [
  'function sanitizeDegradedSummary(text) {',
  '\treturn text.replace(/\\r?\\n/g, " ").replace(/<\\s*(\\/)?\\s*\\uFF5C\\s*DSML\\s*\\uFF5C\\s*([A-Za-z_][A-Za-z0-9_-]*)([^<>]*?)>/g, (_, slash, action, attrs) => "[DSML_TAG: " + (slash || "") + action + (attrs.trim().length > 0 ? " " + attrs.trim() : "") + "]").replace(/\\uFF5C/g, "[FW_BAR]").replace(/\\uFFFD/g, "[REPLACEMENT_CHAR]").replace(/</g, "[LT]").replace(/>/g, "[GT]");',
  '}',
].join(String.fromCharCode(10));
// 保留原白名单（WS_RE + 80-char slice），仅在拼进 message 的那一刻把摘要标点换成占位符。

if (checkOnly) {
  console.log('  ' + (src.includes(MARK) ? 'OK     ' : 'MISSING') + ' ' + MARK);
  console.log('  ' + (src.includes(MARK_MSG) ? 'OK     ' : 'MISSING') + ' ' + MARK_MSG);
  console.log('  ' + (sanitized ? 'OK     ' : 'MISSING') + ' ' + SANITIZE_MARK + ' (A18b)');
  const checksOk = present && sanitized && src.includes(PATCHED_MSG_LINE) && src.includes('[DSML_TAG: ');
  console.log(checksOk ? 'ALL PATCHED' : 'NOT PATCHED');
  process.exit(checksOk ? 0 : 1);
}

// 只升级 2026-12-03..21 以来的原始 A18 形态；A20 已在位时只替换这一条 message 表达式，
// 不重跑旧版全段替换（它会把带 unwrapFinishReason 的 return 覆盖掉）。
if (present && sanitized) {
  if (src.includes(PATCHED_MSG_LINE) && src.includes('[DSML_TAG: ')) {
    console.log('ALREADY_PATCHED (markers present) -> ' + FILE);
    process.exit(0);
  }
  console.error('ERROR: A18b marker present but message guard not in known shape');
  process.exit(2);
}
if (present) {
  if (src.split(ORIG_MSG_LINE).length - 1 !== 1) {
    console.error('ERROR: A18 original message line not unique/missing');
    process.exit(2);
  }
  let upgraded = src.replace(ORIG_MSG_LINE, PATCHED_MSG_LINE);
  if (upgraded.split('function degradedToolCallFailure(message, text) {').length - 1 !== 1) {
    console.error('ERROR: degradedToolCallFailure not unique');
    process.exit(2);
  }
  upgraded = upgraded.replace('function degradedToolCallFailure(message, text) {', SUMMARY_FN + String.fromCharCode(10) + 'function degradedToolCallFailure(message, text) {');
  if (!upgraded.includes('/* ' + SANITIZE_MARK + ' */')) {
    upgraded = upgraded.replace('/* ' + MARK + ':', '/* ' + SANITIZE_MARK + ' */' + String.fromCharCode(10) + '/* ' + MARK + ':');
  }
  const upChecks = [
    ['A18b sanitizer present once', upgraded.split('function sanitizeDegradedSummary(text) {').length - 1 === 1],
    ['A18b tags use readable placeholders', upgraded.includes('[DSML_TAG: ')],
    ['A18b closes angle brackets', upgraded.includes('replace(/</g, "[LT]")') && upgraded.includes('replace(/>/g, "[GT]")')],
    ['A18b message expression present once', upgraded.split(PATCHED_MSG_LINE).length - 1 === 1],
    ['detector unchanged', upgraded.split('function looksLikeDegradedToolCall(blocks) {').length - 1 === 1 && upgraded.includes('if (text.length > DSML_GUARD_MAX_TEXT) return false;')],
    ['A20 returns preserved', (src.split('return unwrapFinishReason({').length - 1) === (upgraded.split('return unwrapFinishReason({').length - 1)],
    ['A20 exports preserved', (src.split('unwrapFinishReason(mapStopReason(').length - 1) === (upgraded.split('unwrapFinishReason(mapStopReason(').length - 1)],
    ['only grew', upgraded.length > src.length],
  ];
  let upBad = false;
  for (const [name, ok] of upChecks) { console.log('  ' + (ok ? 'OK     ' : 'FAIL   ') + name); if (!ok) upBad = true; }
  if (upBad) { console.error('ABORT: A18b self-check failed, nothing written'); process.exit(3); }
  fs.writeFileSync(FILE, upgraded, 'utf8');
  console.log('UPGRADED A18b -> ' + FILE);
  process.exit(0);
}

// ── 锚点 1：在 mapStopReason 的 JSDoc 之前插入检测函数 ─────────────────────────
const ANCHOR_A = '/**\n* Map a terminal pi-ai event to the harness finish reason.';
if (src.split(ANCHOR_A).length - 1 !== 1) {
  console.error('ERROR: anchor A not unique/missing: ' + ANCHOR_A);
  process.exit(2);
}

// dr = 反引号；产物里用它包住 msgText，避免本脚本源码出现嵌套反引号
// dr = 反引号；D = "${"（运行期拼接，脚本源码里不出现反引号和 ${）
const D = String.fromCharCode(36, 123);
const dr = String.fromCharCode(96);
const TPL = String.fromCharCode(96);
const DQ = String.fromCharCode(34);
const HELPERS = [
  '/* dsml-text-leak-guard: relay 把工具调用标记当正文吐出来时，识别它（PATCHES.md A 组 ⑱） */',
  'const DSML_GUARD_MAX_TEXT = 4000;',
  'const DSML_GUARD_TAG = String.fromCharCode(60);',
  'const DSML_GUARD_PATTERN_0 = /(?:^|[^|])<[^<> ]{0,16}DSML[^<> ]{0,16}(?=[ >|:])/u;',
  'const DSML_GUARD_PATTERN_1 = new RegExp(DSML_GUARD_TAG + "tools");',
  'const DSML_GUARD_PATTERN_2 = new RegExp(DSML_GUARD_TAG + "parameter");',
  'const DSML_GUARD_PATTERNS = [DSML_GUARD_PATTERN_0, DSML_GUARD_PATTERN_1, DSML_GUARD_PATTERN_2];',
  'const DSML_GUARD_MARK_MSG = "tool call was degraded to plain text by the relay";',
  `const WS_RE = new RegExp(String.fromCharCode(92) + String.fromCharCode(115) + "+", "g");`,

  'function looksLikeDegradedToolCall(blocks) {',
  '	if (!Array.isArray(blocks) || blocks.length === 0) return false;',
  '	for (const block of blocks) {',
  '		if (!block || block.type !== "text") return false;',
  '	}',
  '	const text = blocks.map((block) => block.text || "").join("");',
  '	if (text.length > DSML_GUARD_MAX_TEXT) return false;',
  '	if (text.trim().length === 0) return false;',
  '	for (const pattern of DSML_GUARD_PATTERNS) {',
  '		if (pattern.test(text)) {',
  '			console.warn("[dsml-text-leak-guard] relay returned tool-call markup as plain text (finish=stop); treating as retryable empty response");',
  '			return true;',
  '		}',
  '	}',
  '	return false;',
  '}',
  ...SUMMARY_FN.split(String.fromCharCode(10)),
  'function degradedToolCallFailure(message, text) {',
  '	return {',
  '		kind: "error",',
  '		failure: {',
  `			message: DSML_GUARD_MARK_MSG + "; content=" + sanitizeDegradedSummary(text.replace(WS_RE, " ").slice(0, 80)),`,
  '			code: EMPTY_RESPONSE_CODE',
  '		}',
  '	};',
  '}',
].join(String.fromCharCode(10));

let out = src;
const helpCount = src.split(ANCHOR_A).length - 1;
if (helpCount !== 1) {
  console.error('ERROR: anchor A count=' + helpCount);
  process.exit(2);
}
out = src.replace(ANCHOR_A, HELPERS + String.fromCharCode(10) + ANCHOR_A);
/* §render */


// ── 锚点 2：mapStopReason 的 case "stop" 分支里插入判定 ─────────────────────────
const ANCHOR_B = `\t\tcase "stop":
\t\t\tif (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return {`;
if (out.split(ANCHOR_B).length - 1 !== 1) {
  console.error('ERROR: anchor B not unique/missing');
  process.exit(2);
}
const PATCH_B = `\t\tcase "stop":
\t\t\tif (looksLikeDegradedToolCall(message.content)) return {
\t\t\t\tkind: "error",
\t\t\t\tfailure: degradedToolCallFailure(message, message.content.map((block) => block.text ?? "").join(""))
\t\t\t};
\t\t\tif (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return {`;
out = out.replace(ANCHOR_B, PATCH_B);

// ── 自检：改动只在预期位置 ───────────────────────────────────────────────────
const checks = [
  ['marker', (HELPERS.split(MARK).length - 1) >= 2 && (out.split(MARK).length - 1) >= 2],
  ['degraded-call site', out.split('looksLikeDegradedToolCall(message.content)').length - 1 === 1],
  ['original empty check intact', out.split('message.content.length === 0 || message.content.every((block) => block.type === "thinking")').length - 1 === 1],
  ['size grew', out.length > src.length]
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
