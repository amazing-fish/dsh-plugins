#!/usr/bin/env node
// apply-dsml-text-leak-guard.mjs — 兜底：工具调用标记被网关降级成正文时，识别并报可重试错误
//
// 背景（2026-12-03 排查，见 PATCHES.md A 组 ⑱ / Issue #29）：
//   ADS 网关（infer-relay-external，provider=ads / model=ads-flash → deepseekv41-flash）偶发在
//   **没有** 输出结构化 tool_calls 的情况下，把模型原生的工具调用标记当普通文本塞进 content，
//   finish_reason=stop。标记里的全角竖线在编码环节被换成 U+FFFD，所以看起来是残片。
//   DSH 侧只看到「一段文本 + stop」，按协议当成「模型说了一句不带工具调用的话」正常收尾。
//
// v2 根因修复（A18/A18b）：
//   1) 修复双层 error envelope 自缺陷：degradedToolCallFailure() 只返回扁平 LlmFailure
//      ({ message, code: EMPTY_RESPONSE_CODE })，由 mapStopReason 唯一外层包一次
//      { kind: "error", failure: ... }，对齐 dsh-llm-pi-ai/src/stream.ts 与
//      dsh-agent-loop/src/agent.ts LlmError.fromFailure(finish.failure) 契约。
//   2) 全新安装补齐 SANITIZE_MARK 与扁平结构标记，杜绝新装后 --check 必败 / 重跑 exit 2。
//   3) 修复检测器误报与漏报：允许 thinking + text 混合块（仅检测与摘要 text 块）；
//      先 O(n) 剔除 Markdown 围栏/行内反引号代码；收紧 DSML/<tools>/<parameter name= 边界。
//   4) 修复 A18b 摘要脱敏：同时识别 \uFF5C、\uFFFD、| 定界符，先脱敏再按 Unicode 码点截断，
//      防止代理对劈裂与长度膨胀。
//   5) 严格结构化 --check（拒绝 marker-only 与旧版双层态）、原地平滑升级（保留 A20 包装与
//      已有 .pristine-dsml 备份）、CRLF 保留、同目录临时文件原子写、--target / --dsh-root
//      与 fail-closed CLI 校验。每次命中仍打印一条 console.warn（并非进程级只打一次）。
//
// 用法：
//   node apply-dsml-text-leak-guard.mjs [--target <file> | --dsh-root <dir>]
//   node apply-dsml-text-leak-guard.mjs --check [--target <file> | --dsh-root <dir>]
//   node apply-dsml-text-leak-guard.mjs --revert [--target <file> | --dsh-root <dir>]
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

export const MARK = 'dsml-text-leak-guard';
export const MARK_MSG = 'tool call was degraded to plain text by the relay';
export const SANITIZE_MARK = 'dsml-guard-written-summary-sanitized';
export const FLAT_MARK = 'dsml-guard-flat-failure-v2';

export const ANCHOR_A = '/**\n* Map a terminal pi-ai event to the harness finish reason.';
export const ANCHOR_B = [
  '\t\tcase "stop":',
  '\t\t\tif (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return {',
].join('\n');

const OLD_CALL_EXPR = 'failure: degradedToolCallFailure(message, message.content.map((block) => block.text ?? "").join(""))';
const NEW_CALL_EXPR = 'failure: degradedToolCallFailure(message, message.content.filter((block) => block && block.type === "text").map((block) => block.text ?? "").join(""))';

const CALL_PREFIX_PLAIN = [
  '\t\tcase "stop":',
  '\t\t\tif (looksLikeDegradedToolCall(message.content)) return {',
  '\t\t\t\tkind: "error",',
  '\t\t\t\t' + NEW_CALL_EXPR,
  '\t\t\t};',
].join('\n');
const CALL_PREFIX_A20 = [
  '\t\tcase "stop":',
  '\t\t\tif (looksLikeDegradedToolCall(message.content)) return unwrapFinishReason({',
  '\t\t\t\tkind: "error",',
  '\t\t\t\t' + NEW_CALL_EXPR,
  '\t\t\t});',
].join('\n');

const SUMMARY_FN = [
  'function sanitizeDegradedSummary(text) {',
  '\tconst normalized = String(text ?? "").replace(WS_RE, " ").trim();',
  '\tif (normalized.length === 0) return "";',
  '\tconst sanitized = normalized',
  '\t\t.replace(/<\\s*(\\/)?\\s*[\\uFF5C\\uFFFD|]\\s*DSML\\s*[\\uFF5C\\uFFFD|]\\s*([A-Za-z_][A-Za-z0-9_-]*)([^<>]*?)>/g, (_, slash, action, attrs) => "[DSML_TAG: " + (slash || "") + action + (attrs.trim().length > 0 ? " " + attrs.trim() : "") + "]")',
  '\t\t.replace(/\\uFF5C/g, "[FW_BAR]")',
  '\t\t.replace(/\\uFFFD/g, "[REPLACEMENT_CHAR]")',
  '\t\t.replace(/</g, "[LT]")',
  '\t\t.replace(/>/g, "[GT]");',
  '\tconst chars = Array.from(sanitized);',
  '\treturn chars.length > DSML_GUARD_MAX_SUMMARY ? chars.slice(0, DSML_GUARD_MAX_SUMMARY).join("") : sanitized;',
  '}',
].join('\n');

const HELPERS = [
  `/* ${SANITIZE_MARK} */`,
  `/* ${FLAT_MARK} */`,
  `/* ${MARK}: relay 把工具调用标记当正文吐出来时，识别它（PATCHES.md A 组 ⑱ / Issue #29） */`,
  'const DSML_GUARD_MAX_TEXT = 4000;',
  'const DSML_GUARD_MAX_SUMMARY = 160;',
  'const DSML_GUARD_PATTERN_0 = /(?:^|[^|｜`])<\\s*\\/?\\s*[\\uFF5C\\uFFFD|]\\s*DSML\\s*[\\uFF5C\\uFFFD|]\\s*[A-Za-z_][A-Za-z0-9_-]*(?=[\\s>\\/|:\\uFF5C\\uFFFD]|$)/u;',
  'const DSML_GUARD_PATTERN_1 = /<\\s*\\/?\\s*tools(?=[\\s>\\/]|$)/i;',
  'const DSML_GUARD_PATTERN_2 = /<\\s*parameter\\s+name\\s*=/i;',
  'const DSML_GUARD_PATTERNS = [DSML_GUARD_PATTERN_0, DSML_GUARD_PATTERN_1, DSML_GUARD_PATTERN_2];',
  `const DSML_GUARD_MARK_MSG = "${MARK_MSG}";`,
  'const WS_RE = /\\s+/g;',
  'function stripMarkdownCodeSegments(text, delim) {',
  '\tconst parts = text.split(delim);',
  '\tif (parts.length < 3) return text;',
  '\tlet out = "";',
  '\tfor (let i = 0; i < parts.length; i++) {',
  '\t\tif (i % 2 === 0 || (parts.length % 2 === 0 && i === parts.length - 1)) out += parts[i];',
  '\t\telse out += " ";',
  '\t}',
  '\treturn out;',
  '}',
  'function stripMarkdownCodeForDetection(text) {',
  '\tconst withoutFences = stripMarkdownCodeSegments(text, "```");',
  '\treturn withoutFences.split("\\n").map((line) => stripMarkdownCodeSegments(line, "`")).join("\\n");',
  '}',
  'function looksLikeDegradedToolCall(blocks) {',
  '\tif (!Array.isArray(blocks) || blocks.length === 0) return false;',
  '\tconst textParts = [];',
  '\tfor (const block of blocks) {',
  '\t\tif (!block || (block.type !== "text" && block.type !== "thinking")) return false;',
  '\t\tif (block.type === "text") textParts.push(typeof block.text === "string" ? block.text : "");',
  '\t}',
  '\tif (textParts.length === 0) return false;',
  '\tconst text = textParts.join("");',
  '\tif (text.length > DSML_GUARD_MAX_TEXT || text.trim().length === 0) return false;',
  '\tconst scanText = stripMarkdownCodeForDetection(text);',
  '\tif (scanText.trim().length === 0) return false;',
  '\tfor (const pattern of DSML_GUARD_PATTERNS) {',
  '\t\tif (pattern.test(scanText)) {',
  `\t\t\tconsole.warn("[${MARK}] relay returned tool-call markup as plain text (finish=stop); treating as retryable empty response");`,
  '\t\t\treturn true;',
  '\t\t}',
  '\t}',
  '\treturn false;',
  '}',
  SUMMARY_FN,
  'function degradedToolCallFailure(message, text) {',
  '\tconst summary = sanitizeDegradedSummary(text);',
  '\treturn {',
  '\t\tmessage: DSML_GUARD_MARK_MSG + (summary.length > 0 ? "; content=" + summary : ""),',
  '\t\tcode: EMPTY_RESPONSE_CODE',
  '\t};',
  '}',
].join('\n');

const PATCH_B = [
  CALL_PREFIX_PLAIN,
  '\t\t\tif (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return {',
].join('\n');

export function defaultTargetPath(homeDir = os.homedir()) {
  return path.join(
    homeDir,
    'npm-global',
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-llm-pi-ai',
    'lib',
    'index.js',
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
      const value = argv[++i];
      if (!value || value.startsWith('-')) {
        return { error: 'ERROR: --target requires a file path' };
      }
      target = value;
    } else if (arg === '--dsh-root') {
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
      ? path.join(path.resolve(dshRoot), 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js')
      : defaultTargetPath();

  return { checkOnly, revert, target: resolvedTarget, pristine: resolvedTarget + '.pristine-dsml' };
}

function normalizeEol(src) {
  return {
    eol: src.includes('\r\n') ? '\r\n' : '\n',
    text: src.replace(/\r\n/g, '\n'),
  };
}

function restoreEol(text, eol) {
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function findHelperBlockRange(text) {
  const anchorIdx = text.indexOf(ANCHOR_A);
  if (anchorIdx === -1 || countOf(text, ANCHOR_A) !== 1) return null;

  const candidates = [
    text.indexOf(`/* ${SANITIZE_MARK} */`),
    text.indexOf(`/* ${FLAT_MARK} */`),
    text.indexOf(`/* ${MARK}:`),
  ].filter((idx) => idx !== -1 && idx < anchorIdx);

  if (candidates.length === 0) return null;
  const start = Math.min(...candidates);
  const block = text.slice(start, anchorIdx);

  if (
    block.includes('function unwrapFinishReason(')
    || block.includes('function mapStopReason(')
    || block.includes('function requestHeaders(')
  ) {
    return null;
  }
  return { start, end: anchorIdx, block };
}

function extractDegradedFailureBody(text) {
  const fnHead = 'function degradedToolCallFailure(message, text) {';
  const start = text.indexOf(fnHead);
  if (start === -1 || countOf(text, fnHead) !== 1) return null;
  const end = text.indexOf(ANCHOR_A, start);
  if (end === -1) return null;
  return text.slice(start, end);
}

export function inspectSource(rawSrc) {
  const { text } = normalizeEol(rawSrc);

  const hasMark = text.includes(MARK);
  const hasMarkMsg = text.includes(MARK_MSG);
  const hasSanitizeMark = text.includes(SANITIZE_MARK);
  const hasFlatMark = text.includes(FLAT_MARK);
  const helperRange = findHelperBlockRange(text);
  const failureBody = extractDegradedFailureBody(text);

  const hasExactHelpers = helperRange !== null
    && helperRange.block.trimEnd() === HELPERS.trimEnd();
  const hasFlatFailure = failureBody !== null
    && failureBody.includes('sanitizeDegradedSummary(text)')
    && failureBody.includes('code: EMPTY_RESPONSE_CODE')
    && !failureBody.includes('kind: "error"')
    && !failureBody.includes('failure: {');

  const callPlainCount = countOf(text, CALL_PREFIX_PLAIN);
  const callA20Count = countOf(text, CALL_PREFIX_A20);
  const hasNewCallSite = (callPlainCount + callA20Count) === 1
    && countOf(text, OLD_CALL_EXPR) === 0;
  const hasOldCallSite = countOf(text, OLD_CALL_EXPR) === 1;
  const hasA4EmptyCheck = countOf(
    text,
    'if (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return ',
  ) === 1;

  const hasAnySignal = hasMark || hasMarkMsg || hasSanitizeMark || hasFlatMark
    || text.includes('looksLikeDegradedToolCall(')
    || text.includes('sanitizeDegradedSummary(')
    || text.includes('degradedToolCallFailure(');

  const checks = [
    [MARK, hasMark],
    [MARK_MSG, hasMarkMsg],
    [`${SANITIZE_MARK} (A18b)`, hasSanitizeMark],
    [`${FLAT_MARK} (flat failure)`, hasFlatMark],
    ['exact helper block', hasExactHelpers],
    ['flat degradedToolCallFailure body', hasFlatFailure],
    ['updated call site (text-only filter)', hasNewCallSite],
    ['A4 empty/thinking check intact', hasA4EmptyCheck],
  ];

  let state;
  if (checks.every(([, ok]) => ok)) {
    state = 'patched';
  } else if (!hasAnySignal) {
    state = countOf(text, ANCHOR_A) === 1 && countOf(text, ANCHOR_B) === 1
      ? 'pristine'
      : 'anchor_miss';
  } else if (
    helperRange !== null
    && helperRange.block.includes('function looksLikeDegradedToolCall(blocks) {')
    && helperRange.block.includes('function degradedToolCallFailure(message, text) {')
    && hasOldCallSite
    && hasA4EmptyCheck
    && !hasFlatFailure
  ) {
    state = 'legacy';
  } else if (
    !text.includes('function looksLikeDegradedToolCall(')
    && !text.includes('function degradedToolCallFailure(')
    && !text.includes('function sanitizeDegradedSummary(')
  ) {
    state = 'marker_only';
  } else {
    state = 'partial';
  }

  return {
    state,
    hasA20Wrap: callA20Count === 1 || text.includes('return unwrapFinishReason({'),
    checks,
  };
}

export function patchSource(rawSrc) {
  const { eol, text } = normalizeEol(rawSrc);
  const before = inspectSource(rawSrc);

  if (before.state === 'patched') {
    return { status: 'already_patched', output: rawSrc, inspection: before };
  }

  if (before.state === 'pristine') {
    let out = text.replace(ANCHOR_A, HELPERS + '\n' + ANCHOR_A);
    out = out.replace(ANCHOR_B, PATCH_B);
    const after = inspectSource(out);
    if (after.state !== 'patched') {
      return { status: 'error', exitCode: 3, message: 'ABORT: self-check failed after fresh apply — nothing written', inspection: after };
    }
    return { status: 'applied', output: restoreEol(out, eol), inspection: after };
  }

  if (before.state === 'legacy') {
    const helperRange = findHelperBlockRange(text);
    if (helperRange === null) {
      return { status: 'error', exitCode: 2, message: 'ERROR: legacy helper block could not be isolated — nothing written', inspection: before };
    }
    const a20ReturnsBefore = countOf(text, 'return unwrapFinishReason({');
    const a20ExportsBefore = countOf(text, 'unwrapFinishReason(mapStopReason(');

    let out = text.slice(0, helperRange.start) + HELPERS + '\n' + text.slice(helperRange.end);
    out = out.replace(OLD_CALL_EXPR, NEW_CALL_EXPR);

    const a20Preserved = countOf(out, 'return unwrapFinishReason({') === a20ReturnsBefore
      && countOf(out, 'unwrapFinishReason(mapStopReason(') === a20ExportsBefore;
    const after = inspectSource(out);
    if (after.state !== 'patched' || !a20Preserved) {
      return {
        status: 'error',
        exitCode: 3,
        message: 'ABORT: self-check failed after in-place upgrade — nothing written',
        inspection: after,
      };
    }
    return { status: 'upgraded', output: restoreEol(out, eol), inspection: after, a20Preserved };
  }

  return {
    status: 'error',
    exitCode: 2,
    message: `ERROR: target is in unsupported state "${before.state}" — aborting, nothing written`,
    inspection: before,
  };
}

function atomicWriteFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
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

function printInspection(inspection) {
  for (const [label, ok] of inspection.checks) {
    console.log('  ' + (ok ? 'OK     ' : 'MISSING') + ' ' + label);
  }
}

function main(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.error) {
    console.error(parsed.error);
    return 1;
  }

  const { checkOnly, revert, target, pristine } = parsed;
  if (!fs.existsSync(target)) {
    console.error('ERROR: target not found -> ' + target);
    return 1;
  }

  if (revert) {
    if (!fs.existsSync(pristine)) {
      console.error('ERROR: no pristine backup at ' + pristine + ' — refusing to revert; nothing written');
      return 1;
    }
    const backup = fs.readFileSync(pristine, 'utf8');
    atomicWriteFileSync(target, backup);
    console.log('REVERTED from ' + pristine);
    return 0;
  }

  const rawSrc = fs.readFileSync(target, 'utf8');
  if (checkOnly) {
    const inspection = inspectSource(rawSrc);
    printInspection(inspection);
    if (inspection.state === 'patched') {
      console.log('ALL PATCHED');
      return 0;
    }
    console.log(`NOT PATCHED (state=${inspection.state})`);
    return 1;
  }

  const result = patchSource(rawSrc);
  if (result.status === 'already_patched') {
    console.log('ALREADY_PATCHED -> ' + target);
    return 0;
  }
  if (result.status === 'error') {
    printInspection(result.inspection);
    console.error(result.message);
    return result.exitCode;
  }

  if (result.status === 'applied' && !fs.existsSync(pristine)) {
    atomicWriteFileSync(pristine, rawSrc);
  }
  atomicWriteFileSync(target, result.output);
  if (result.status === 'upgraded') {
    console.log('UPGRADED A18/A18b (flat failure v2) -> ' + target);
    console.log('pristine backup preserved -> ' + pristine);
  } else {
    console.log('APPLIED -> ' + target);
    console.log('pristine: ' + pristine);
  }
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  process.exit(main());
}
