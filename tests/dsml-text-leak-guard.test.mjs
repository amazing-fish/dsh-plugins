import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MARK,
  MARK_MSG,
  SANITIZE_MARK,
  FLAT_MARK,
  inspectSource,
  patchSource,
} from '../patches/dsh-llm-pi-ai/apply-dsml-text-leak-guard.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const A18_SCRIPT = path.join(REPO_ROOT, 'patches/dsh-llm-pi-ai/apply-dsml-text-leak-guard.mjs');
const A20_SCRIPT = path.join(REPO_ROOT, 'patches/dsh-llm-pi-ai/apply-piai-finish-envelope-guard.mjs');
const A19_SCRIPT = path.join(REPO_ROOT, 'patches/dsh-llm/apply-llmerror-empty-message-guard.mjs');
const A21_SCRIPT = path.join(REPO_ROOT, 'patches/dsh-llm/apply-llm-adapterfailure-envelope-guard.mjs');

// Minimal dsh-llm-pi-ai@0.3.0-rc.4 fixture (with A4 already applied, matching real apply order).
function makePiAiFixture() {
  return [
    'const EMPTY_RESPONSE_CODE = "EMPTY_RESPONSE";',
    'const CONTEXT_WINDOW_EXCEEDED_CODE = "CONTEXT_WINDOW_EXCEEDED";',
    'const isContextOverflow = () => false;',
    'const isContextWindowExceededError = () => false;',
    'const responseFacts = () => ({});',
    'const failedResponse = () => undefined;',
    'const classifyPiAiError = () => "UNKNOWN";',
    'const mapUsage = (u) => u;',
    'const toPiReplayState = () => undefined;',
    'class LlmError extends Error { constructor(m, c) { super(m); this.code = c; } }',
    '/**\n* Map a terminal pi-ai event to the harness finish reason.\n*/',
    'function mapStopReason(message, contextWindow, response) {',
    '\tconst piAiOverflow = isContextOverflow(message, contextWindow);',
    '\tconst harnessOverflow = message.stopReason === "error" && message.errorMessage !== void 0 && isContextWindowExceededError(message.errorMessage);',
    '\tif (piAiOverflow || harnessOverflow) return {',
    '\t\tkind: "error",',
    '\t\tfailure: {',
    '\t\t\tmessage: message.errorMessage ?? `pi-ai detected context overflow for model "${message.model}"`,',
    '\t\t\tcode: CONTEXT_WINDOW_EXCEEDED_CODE,',
    '\t\t\t...message.errorMessage === void 0 ? {} : responseFacts(message.errorMessage, response)',
    '\t\t}',
    '\t};',
    '\tswitch (message.stopReason) {',
    '\t\tcase "stop":',
    '\t\t\tif (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return {',
    '\t\t\t\tkind: "error",',
    '\t\t\t\tfailure: {',
    '\t\t\t\t\tmessage: `model "${message.model}" returned a completed response with no content${message.content.length > 0 ? " (reasoning only)" : ""}`,',
    '\t\t\t\t\tcode: EMPTY_RESPONSE_CODE',
    '\t\t\t\t}',
    '\t\t\t};',
    '\t\t\treturn { kind: "stop" };',
    '\t\tcase "length": return { kind: "max-tokens" };',
    '\t\tcase "toolUse": return { kind: "tool-calls" };',
    '\t\tcase "pending": return {',
    '\t\t\tkind: "error",',
    '\t\t\tfailure: {',
    '\t\t\t\tmessage: `pi-ai stream for model "${message.model}" ended pending`,',
    '\t\t\t\tcode: "PI_AI_ERROR"',
    '\t\t\t}',
    '\t\t};',
    '\t\tcase "deferred": return {',
    '\t\t\tkind: "error",',
    '\t\t\tfailure: {',
    '\t\t\t\tmessage: `pi-ai deferred response for model "${message.model}" is not supported`,',
    '\t\t\t\tcode: "PI_AI_ERROR"',
    '\t\t\t}',
    '\t\t};',
    '\t\tcase "aborted": return {',
    '\t\t\tkind: "aborted",',
    '\t\t\tfailure: {',
    '\t\t\t\tmessage: message.errorMessage ?? "pi-ai stream aborted",',
    '\t\t\t\tcode: "ABORTED"',
    '\t\t\t}',
    '\t\t};',
    '\t\tcase "error": {',
    '\t\t\tconst text = message.errorMessage ?? "pi-ai stream error";',
    '\t\t\treturn {',
    '\t\t\t\tkind: "error",',
    '\t\t\t\tfailure: {',
    '\t\t\t\t\tmessage: text,',
    '\t\t\t\t\tcode: classifyPiAiError(text, failedResponse(text, response)?.status, message.rawStopReason),',
    '\t\t\t\t\t...responseFacts(text, response)',
    '\t\t\t\t}',
    '\t\t\t};',
    '\t\t}',
    '\t}',
    '}',
    'async function* toStreamChunks(events, contextWindow, callerSignal, requestedModel, prefixDigest, lastResponse) {',
    '\tlet argumentsError;',
    '\tfor await (const event of events) {',
    '\t\tswitch (event.type) {',
    '\t\t\tcase "done":',
    '\t\t\t\tyield { type: "usage", usage: mapUsage(event.message.usage) };',
    '\t\t\t\tif (argumentsError !== void 0 && event.message.stopReason !== "length") throw new LlmError(argumentsError, "INVALID_TOOL_ARGUMENTS");',
    '\t\t\t\tyield {',
    '\t\t\t\t\ttype: "finish",',
    '\t\t\t\t\treason: mapStopReason(event.message, contextWindow),',
    '\t\t\t\t\treplayState: toPiReplayState(event.message, requestedModel, prefixDigest)',
    '\t\t\t\t};',
    '\t\t\t\treturn;',
    '\t\t\tcase "error":',
    '\t\t\t\tyield { type: "usage", usage: mapUsage(event.error.usage) };',
    '\t\t\t\tyield {',
    '\t\t\t\t\ttype: "finish",',
    '\t\t\t\t\treason: mapStopReason(callerSignal?.aborted ? {',
    '\t\t\t\t\t\t...event.error,',
    '\t\t\t\t\t\tstopReason: "aborted"',
    '\t\t\t\t\t} : event.error, contextWindow, lastResponse?.())',
    '\t\t\t\t};',
    '\t\t\t\treturn;',
    '\t\t}',
    '\t}',
    '}',
    '',
  ].join('\n');
}

// Exact legacy pre-fix A18b helper block (from lib.index.js@0.3.0-rc.4.patch) to test old-fails & upgrade paths.
function makeLegacyPiAiFixture({ withSanitizeMark = true, withSanitizer = true } = {}) {
  const base = makePiAiFixture();
  const lines = [];
  if (withSanitizer && withSanitizeMark) lines.push('/* dsml-guard-written-summary-sanitized */');
  lines.push('/* dsml-text-leak-guard: relay 把工具调用标记当正文吐出来时，识别它（PATCHES.md A 组 ⑱） */');
  lines.push('const DSML_GUARD_MAX_TEXT = 4000;');
  lines.push('const DSML_GUARD_TAG = String.fromCharCode(60);');
  lines.push('const DSML_GUARD_PATTERN_0 = /(?:^|[^|])<[^<> ]{0,16}DSML[^<> ]{0,16}(?=[ >|:])/u;');
  lines.push('const DSML_GUARD_PATTERN_1 = new RegExp(DSML_GUARD_TAG + "tools");');
  lines.push('const DSML_GUARD_PATTERN_2 = new RegExp(DSML_GUARD_TAG + "parameter");');
  lines.push('const DSML_GUARD_PATTERNS = [DSML_GUARD_PATTERN_0, DSML_GUARD_PATTERN_1, DSML_GUARD_PATTERN_2];');
  lines.push('const DSML_GUARD_MARK_MSG = "tool call was degraded to plain text by the relay";');
  lines.push('const WS_RE = new RegExp(String.fromCharCode(92) + String.fromCharCode(115) + "+", "g");');
  lines.push('function looksLikeDegradedToolCall(blocks) {');
  lines.push('\tif (!Array.isArray(blocks) || blocks.length === 0) return false;');
  lines.push('\tfor (const block of blocks) { if (!block || block.type !== "text") return false; }');
  lines.push('\tconst text = blocks.map((block) => block.text || "").join("");');
  lines.push('\tif (text.length > DSML_GUARD_MAX_TEXT || text.trim().length === 0) return false;');
  lines.push('\tfor (const pattern of DSML_GUARD_PATTERNS) { if (pattern.test(text)) return true; }');
  lines.push('\treturn false;');
  lines.push('}');
  if (withSanitizer) {
    lines.push('function sanitizeDegradedSummary(text) {');
    lines.push('\treturn text.replace(/\\r?\\n/g, " ").replace(/<\\s*(\\/)?\\s*\\uFF5C\\s*DSML\\s*\\uFF5C\\s*([A-Za-z_][A-Za-z0-9_-]*)([^<>]*?)>/g, (_, slash, action, attrs) => "[DSML_TAG: " + (slash || "") + action + (attrs.trim().length > 0 ? " " + attrs.trim() : "") + "]").replace(/\\uFF5C/g, "[FW_BAR]").replace(/\\uFFFD/g, "[REPLACEMENT_CHAR]").replace(/</g, "[LT]").replace(/>/g, "[GT]");');
    lines.push('}');
  }
  lines.push('function degradedToolCallFailure(message, text) {');
  lines.push('\treturn {');
  lines.push('\t\tkind: "error",');
  lines.push('\t\tfailure: {');
  lines.push(
    withSanitizer
      ? '\t\t\tmessage: DSML_GUARD_MARK_MSG + "; content=" + sanitizeDegradedSummary(text.replace(WS_RE, " ").slice(0, 80)),'
      : '\t\t\tmessage: DSML_GUARD_MARK_MSG + "; content=" + text.replace(WS_RE, " ").slice(0, 80),'
  );
  lines.push('\t\t\tcode: EMPTY_RESPONSE_CODE');
  lines.push('\t\t}');
  lines.push('\t};');
  lines.push('}');
  const anchorA = '/**\n* Map a terminal pi-ai event to the harness finish reason.';
  const anchorB = '\t\tcase "stop":\n\t\t\tif (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return {';
  const legacyPatchB = [
    '\t\tcase "stop":',
    '\t\t\tif (looksLikeDegradedToolCall(message.content)) return {',
    '\t\t\t\tkind: "error",',
    '\t\t\t\tfailure: degradedToolCallFailure(message, message.content.map((block) => block.text ?? "").join(""))',
    '\t\t\t};',
    '\t\t\tif (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return {',
  ].join('\n');
  return base.replace(anchorA, lines.join('\n') + '\n' + anchorA).replace(anchorB, legacyPatchB);
}

// Minimal dsh-llm@0.3.0-rc.4 fixture matching LlmError / normalizeLlmFailure / adapterFailureChunk anchors.
function makeLlmFixture() {
  return [
    'class HarnessError extends Error {',
    '\tconstructor(message, code, options) { super(message, options); this.code = code; }',
    '}',
    'var LlmError = class LlmError extends HarnessError {',
    '\tconstructor(message, code, options) {',
    '\t\tif (typeof message !== "string" || message.length === 0) throw new Error("LlmError message must be a non-empty string");',
    '\t\tif (typeof code !== "string" || code.length === 0) throw new Error("LlmError code must be a non-empty string");',
    '\t\tsuper(message, code, options);',
    '\t\tthis.name = "LlmError";',
    '\t\tthis.failure = Object.freeze({ message, code });',
    '\t}',
    '\tstatic fromFailure(failure, options) {',
    '\t\treturn new LlmError(failure.message, failure.code, {',
    '\t\t\t...failure,',
    '\t\t\t...options',
    '\t\t});',
    '\t}',
    '};',
    'function thrownMessage(v) { return String(v) || "LLM adapter failed"; }',
    'function ownErrorCode(error) { const d = Object.getOwnPropertyDescriptor(error, "code"); return d !== void 0 && "value" in d ? d.value : void 0; }',
    'function failureSnapshot(value) {',
    '\tif (typeof value !== "object" || value === null) return void 0;',
    '\tif (typeof value.message !== "string" || value.message.length === 0 || typeof value.code !== "string" || value.code.length === 0) return void 0;',
    '\treturn Object.freeze({ message: value.message, code: value.code });',
    '}',
    'function ownFailureSnapshot(error) { const d = Object.getOwnPropertyDescriptor(error, "failure"); return d !== void 0 && "value" in d ? failureSnapshot(d.value) : void 0; }',
    'function errorMessage(error) { return typeof error.message === "string" && error.message.length > 0 ? error.message : "LLM adapter failed"; }',
    'function harnessErrorCode(error) { return error instanceof HarnessError ? error.code : "UNKNOWN"; }',
    '/**\n* Detach serializable provider facts from a value thrown by an adapter.\n*/',
    'function normalizeLlmFailure(value) {',
    '\tconst error = value instanceof Error ? value : new HarnessError(thrownMessage(value), "UNKNOWN", { cause: value });',
    '\tconst carried = ownFailureSnapshot(error);',
    '\tif (carried !== void 0 && carried.code === ownErrorCode(error)) return carried;',
    '\treturn Object.freeze({ message: errorMessage(error), code: harnessErrorCode(error) });',
    '}',
    'function adapterFailureChunk(error, signal) {',
    '\tconst failure = normalizeLlmFailure(error);',
    '\treturn { type: "finish", reason: signal?.aborted || failure.code === "ABORTED" ? { kind: "aborted", failure } : { kind: "error", failure } };',
    '}',
    '',
  ].join('\n');
}

function loadPiAiRuntime(source) {
  const warnings = [];
  const ctx = {
    Object, Array, String, Number, RegExp, console: { warn: (...args) => warnings.push(args.join(' ')) },
  };
  vm.runInNewContext(
    `"use strict";\n${source}\nthis.mapStopReason = mapStopReason;\nthis.toStreamChunks = toStreamChunks;\nthis.looks = looksLikeDegradedToolCall;\nthis.san = sanitizeDegradedSummary;\nthis.fail = degradedToolCallFailure;`,
    ctx,
  );
  return { ...ctx, warnings };
}

function loadLlmRuntime(source) {
  const warnings = [];
  const ctx = {
    Object, Error, Set, String, console: { warn: (...args) => warnings.push(args.join(' ')) },
  };
  vm.runInNewContext(
    `"use strict";\n${source}\nthis.LlmError = LlmError;\nthis.normalizeLlmFailure = normalizeLlmFailure;\nthis.adapterFailureChunk = adapterFailureChunk;`,
    ctx,
  );
  return { ...ctx, warnings };
}

function setupIsolatedHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a18-test-'));
  const piAiPath = path.join(home, 'npm-global/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js');
  const llmPath = path.join(home, 'npm-global/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js');
  fs.mkdirSync(path.dirname(piAiPath), { recursive: true });
  fs.mkdirSync(path.dirname(llmPath), { recursive: true });
  return {
    home,
    piAiPath,
    llmPath,
    env: { ...process.env, HOME: home, USERPROFILE: home },
    cleanup: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}

function runScript(script, args = [], env = process.env) {
  return spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
}

test('old-fails / new-passes: eliminates double error envelope across rc.4 stream -> LlmError.fromFailure -> normalizeLlmFailure', () => {
  const llm = loadLlmRuntime(makeLlmFixture());
  const legacyPiAi = loadPiAiRuntime(makeLegacyPiAiFixture());
  const msg = { model: 'ads-flash', stopReason: 'stop', content: [{ type: 'text', text: '<｜DSML｜invoke name="bash">' }] };

  // Old A18/A18b produces doubly nested envelope and breaks retry + LlmError.fromFailure
  const oldReason = legacyPiAi.mapStopReason(msg, 128000);
  assert.equal(oldReason.kind, 'error');
  assert.equal(oldReason.failure.code, undefined);
  assert.equal(oldReason.failure.message, undefined);
  assert.throws(() => llm.LlmError.fromFailure(oldReason.failure), /LlmError message must be a non-empty string/);

  // New A18/A18b produces flat LlmFailure matching upstream stream.ts contract
  const patched = patchSource(makePiAiFixture());
  assert.equal(patched.status, 'applied');
  const newPiAi = loadPiAiRuntime(patched.output);
  const newReason = newPiAi.mapStopReason(msg, 128000);
  assert.equal(newReason.kind, 'error');
  assert.equal(newReason.failure.code, 'EMPTY_RESPONSE');
  assert.match(newReason.failure.message, /\[DSML_TAG: invoke name="bash"\]/);
  assert.equal(newReason.failure.kind, undefined);
  assert.equal(newReason.failure.failure, undefined);
  assert.equal(newPiAi.warnings.length, 1);

  const err = llm.LlmError.fromFailure(newReason.failure);
  assert.equal(err.code, 'EMPTY_RESPONSE');
  assert.equal(err.message, newReason.failure.message);
  const chunk = llm.adapterFailureChunk(err);
  assert.equal(chunk.reason.kind, 'error');
  assert.equal(chunk.reason.failure.code, 'EMPTY_RESPONSE');
  assert.equal(chunk.reason.failure.message, newReason.failure.message);
});

test('full CLI lifecycle: fresh apply -> check -> reapply (idempotent) -> revert -> check + fail-closed guards', () => {
  const iso = setupIsolatedHome();
  try {
    const pristine = makePiAiFixture();
    fs.writeFileSync(iso.piAiPath, pristine, 'utf8');

    // No-backup --revert must fail closed without mutating target
    const revNoBak = runScript(A18_SCRIPT, ['--revert', '--target', iso.piAiPath], iso.env);
    assert.equal(revNoBak.status, 1);
    assert.equal(fs.readFileSync(iso.piAiPath, 'utf8'), pristine);

    // Conflicting / malformed flags fail closed without mutating target
    assert.equal(runScript(A18_SCRIPT, ['--check', '--revert', '--target', iso.piAiPath], iso.env).status, 1);
    assert.equal(runScript(A18_SCRIPT, ['--target'], iso.env).status, 1);
    assert.equal(runScript(A18_SCRIPT, ['--dsh-root'], iso.env).status, 1);
    assert.equal(runScript(A18_SCRIPT, ['--unknown', '--target', iso.piAiPath], iso.env).status, 1);
    assert.equal(runScript(A18_SCRIPT, ['--target', iso.piAiPath, '--dsh-root', iso.home], iso.env).status, 1);
    assert.equal(fs.readFileSync(iso.piAiPath, 'utf8'), pristine);

    // Fresh apply via --dsh-root
    const dshRoot = path.join(iso.home, 'npm-global/node_modules/@deepseek-ai/dsh');
    const app1 = runScript(A18_SCRIPT, ['--dsh-root', dshRoot], iso.env);
    assert.equal(app1.status, 0, app1.stderr);
    const patchedBytes = fs.readFileSync(iso.piAiPath, 'utf8');
    assert.ok(patchedBytes.includes(SANITIZE_MARK));
    assert.ok(patchedBytes.includes(FLAT_MARK));

    // Check passes strictly after fresh install (regression for missing SANITIZE_MARK)
    const chk1 = runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env);
    assert.equal(chk1.status, 0, chk1.stdout + chk1.stderr);
    assert.match(chk1.stdout, /ALL PATCHED/);

    // Reapply is a strict no-op
    const app2 = runScript(A18_SCRIPT, ['--target', iso.piAiPath], iso.env);
    assert.equal(app2.status, 0, app2.stderr);
    assert.match(app2.stdout, /ALREADY_PATCHED/);
    assert.equal(fs.readFileSync(iso.piAiPath, 'utf8'), patchedBytes);

    // Revert restores exact pristine bytes and leaves check failing
    const rev = runScript(A18_SCRIPT, ['--revert', '--target', iso.piAiPath], iso.env);
    assert.equal(rev.status, 0, rev.stderr);
    assert.equal(fs.readFileSync(iso.piAiPath, 'utf8'), pristine);
    assert.equal(runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env).status, 1);

    // No stray atomic temp files remain
    const dirEntries = fs.readdirSync(path.dirname(iso.piAiPath));
    assert.deepEqual(dirEntries.filter((f) => f.includes('.tmp.')), []);
  } finally {
    iso.cleanup();
  }
});

test('CRLF preservation on apply and idempotent check', () => {
  const iso = setupIsolatedHome();
  try {
    const crlfPristine = makePiAiFixture().replace(/\n/g, '\r\n');
    fs.writeFileSync(iso.piAiPath, crlfPristine, 'utf8');

    const app = runScript(A18_SCRIPT, ['--target', iso.piAiPath], iso.env);
    assert.equal(app.status, 0, app.stderr);
    const out = fs.readFileSync(iso.piAiPath, 'utf8');
    assert.ok(out.includes('\r\n'));
    assert.equal(out.replace(/\r\n/g, '').includes('\n'), false);
    assert.equal(runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env).status, 0);
  } finally {
    iso.cleanup();
  }
});

test('strict --check rejects marker-only, partial, anchor_miss, and legacy double-envelope A18/A18b states', () => {
  const iso = setupIsolatedHome();
  try {
    // Pure comments with every marker string
    fs.writeFileSync(iso.piAiPath, `// ${MARK}\n// ${MARK_MSG}\n// ${SANITIZE_MARK}\n// ${FLAT_MARK}\n`, 'utf8');
    const rMarker = runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env);
    assert.equal(rMarker.status, 1);
    assert.match(rMarker.stdout, /state=marker_only/);
    assert.equal(runScript(A18_SCRIPT, ['--target', iso.piAiPath], iso.env).status, 2);

    // Partial state (helper function present, call site missing)
    const partial = patchSource(makePiAiFixture()).output.replace(
      'if (looksLikeDegradedToolCall(message.content))',
      'if (false)',
    );
    fs.writeFileSync(iso.piAiPath, partial, 'utf8');
    const rPartial = runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env);
    assert.equal(rPartial.status, 1);
    assert.match(rPartial.stdout, /state=partial/);
    assert.equal(runScript(A18_SCRIPT, ['--target', iso.piAiPath], iso.env).status, 2);

    // Anchor miss state (no signals and anchors absent)
    fs.writeFileSync(iso.piAiPath, 'export const unrelated = 1;\n', 'utf8');
    const rMiss = runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env);
    assert.equal(rMiss.status, 1);
    assert.match(rMiss.stdout, /state=anchor_miss/);

    // Legacy A18 (no sanitizer) and legacy A18b (double-wrapped) must fail --check
    fs.writeFileSync(iso.piAiPath, makeLegacyPiAiFixture({ withSanitizer: false }), 'utf8');
    assert.equal(inspectSource(fs.readFileSync(iso.piAiPath, 'utf8')).state, 'legacy');
    assert.equal(runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env).status, 1);

    fs.writeFileSync(iso.piAiPath, makeLegacyPiAiFixture({ withSanitizer: true, withSanitizeMark: false }), 'utf8');
    assert.equal(inspectSource(fs.readFileSync(iso.piAiPath, 'utf8')).state, 'legacy');
    assert.equal(runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env).status, 1);

    // Legacy guard must refuse to silently delete unrelated helper between stray comment and ANCHOR_A
    const withUnrelated = `/* ${MARK}: note */\nfunction unrelatedHelper() { return 42; }\n` + makeLegacyPiAiFixture({ withSanitizer: true, withSanitizeMark: true });
    assert.equal(inspectSource(withUnrelated).state, 'legacy');
    const upUnrelated = patchSource(withUnrelated);
    assert.equal(upUnrelated.status, 'upgraded');
    assert.ok(upUnrelated.output.includes('function unrelatedHelper() { return 42; }'));
  } finally {
    iso.cleanup();
  }
});

test('atomic writes preserve mode/symlink, revert preserves raw bytes, CLI handles dir/duplicate/symlink invocation', () => {
  const iso = setupIsolatedHome();
  try {
    const realFile = path.join(iso.home, 'real-index.js');
    const linkFile = path.join(iso.home, 'link-index.js');
    const pristine = makePiAiFixture();
    fs.writeFileSync(realFile, pristine, { encoding: 'utf8', mode: 0o640 });
    fs.symlinkSync(realFile, linkFile);

    // Symlink target updates real file and preserves symlink + 0640 mode
    const app = runScript(A18_SCRIPT, ['--target', linkFile], iso.env);
    assert.equal(app.status, 0, app.stderr);
    assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true);
    assert.equal(fs.statSync(realFile).mode & 0o777, 0o640);
    assert.ok(fs.readFileSync(realFile, 'utf8').includes(FLAT_MARK));

    // Directory target & duplicate --target fail closed
    const rDir = runScript(A18_SCRIPT, ['--check', '--target', iso.home], iso.env);
    assert.equal(rDir.status, 1);
    assert.match(rDir.stderr, /not a regular file/);
    assert.equal(runScript(A18_SCRIPT, ['--check', '--target', realFile, '--target', linkFile], iso.env).status, 1);

    // Invoking script through symlink still executes CLI cleanly
    const scriptLink = path.join(iso.home, 'apply-link.mjs');
    fs.symlinkSync(A18_SCRIPT, scriptLink);
    const viaLink = runScript(scriptLink, ['--check', '--target', realFile], iso.env);
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.match(viaLink.stdout, /ALL PATCHED/);

    // Binary-safe --revert restores raw bytes verbatim
    const rawBackup = Buffer.from([0x2f, 0x2f, 0x20, 0xff, 0xfe, 0x0a]);
    fs.writeFileSync(realFile + '.pristine-dsml', rawBackup);
    assert.equal(runScript(A18_SCRIPT, ['--revert', '--target', realFile], iso.env).status, 0);
    assert.equal(fs.readFileSync(realFile).equals(rawBackup), true);

    // Fresh apply with pre-existing differing backup warns without overwriting backup
    const oldBak = Buffer.from('/* OLD_VERSION_BACKUP */\n');
    fs.writeFileSync(realFile, pristine, 'utf8');
    fs.writeFileSync(realFile + '.pristine-dsml', oldBak);
    const warnApp = runScript(A18_SCRIPT, ['--target', realFile], iso.env);
    assert.equal(warnApp.status, 0);
    assert.match(warnApp.stderr, /existing backup differs/);
    assert.equal(fs.readFileSync(realFile + '.pristine-dsml').equals(oldBak), true);
  } finally {
    iso.cleanup();
  }
});

test('in-place upgrades from legacy A18, legacy A18b, and A18b+A20 preserve A20 wraps and .pristine-dsml backup', () => {
  const iso = setupIsolatedHome();
  try {
    const sentinelBackup = '/* ORIGINAL_PRISTINE_SENTINEL */\n';
    fs.writeFileSync(iso.piAiPath + '.pristine-dsml', sentinelBackup, 'utf8');

    // Case 1: legacy A18 (no sanitizer)
    fs.writeFileSync(iso.piAiPath, makeLegacyPiAiFixture({ withSanitizer: false }), 'utf8');
    assert.equal(runScript(A18_SCRIPT, ['--target', iso.piAiPath], iso.env).status, 0);
    assert.equal(runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env).status, 0);
    assert.equal(fs.readFileSync(iso.piAiPath + '.pristine-dsml', 'utf8'), sentinelBackup);

    // Case 2: legacy A18b + A20 applied on top
    fs.writeFileSync(iso.piAiPath, makeLegacyPiAiFixture({ withSanitizer: true, withSanitizeMark: true }), 'utf8');
    const a20App = runScript(A20_SCRIPT, [], iso.env);
    assert.equal(a20App.status, 0, a20App.stderr + a20App.stdout);
    assert.equal(runScript(A20_SCRIPT, ['--check'], iso.env).status, 0);

    const up = runScript(A18_SCRIPT, ['--target', iso.piAiPath], iso.env);
    assert.equal(up.status, 0, up.stderr + up.stdout);
    assert.match(up.stdout, /UPGRADED/);
    assert.equal(fs.readFileSync(iso.piAiPath + '.pristine-dsml', 'utf8'), sentinelBackup);
    assert.equal(runScript(A18_SCRIPT, ['--check', '--target', iso.piAiPath], iso.env).status, 0);
    assert.equal(runScript(A20_SCRIPT, ['--check'], iso.env).status, 0);
    assert.equal(runScript(A18_SCRIPT, ['--target', iso.piAiPath], iso.env).status, 0);

    // Runtime check on upgraded A18b+A20 file
    const upgradedSrc = fs.readFileSync(iso.piAiPath, 'utf8');
    const rt = loadPiAiRuntime(upgradedSrc);
    const out = rt.mapStopReason({ model: 'ads-flash', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'secret thought' }, { type: 'text', text: '<\uFFFDDSML\uFFFDfunction_calls>' }] }, 128000);
    assert.equal(out.kind, 'error');
    assert.equal(out.failure.code, 'EMPTY_RESPONSE');
    assert.doesNotMatch(out.failure.message, /secret thought/);
  } finally {
    iso.cleanup();
  }
});

test('detector true positives/negatives (incl. CommonMark fences & run parity), toStreamChunks, and normal stopReason compatibility', async () => {
  const rt = loadPiAiRuntime(patchSource(makePiAiFixture()).output);

  // True positives (incl. backtick parity inversion, inline triple backticks, multi-UFFFD, leading unmatched backtick)
  for (const sample of [
    '<｜DSML｜invoke name="bash">',
    '<｜DSML｜function_calls\n>',
    '<\uFFFDDSML\uFFFDfunction_calls>',
    '<\uFFFD\uFFFD\uFFFDDSML\uFFFD\uFFFD\uFFFDinvoke name="bash">',
    '<|DSML|invoke name="read">',
    '</｜DSML｜invoke>',
    '<tools>\nread\n</tools>',
    '<parameter name="cmd">ls</parameter>',
    'prefix <｜DSML｜invoke name="bash"> `echo hi`',
    'Note ``foo ` bar`` <｜DSML｜invoke name="bash"> `x`',
    'The delimiter is "```" (triple).\n<｜DSML｜invoke name="bash">\nEnd "```"',
    '`<｜DSML｜invoke name="bash">',
  ]) {
    assert.equal(rt.looks([{ type: 'text', text: sample }]), true, `expected match for ${JSON.stringify(sample)}`);
  }

  // Thinking + text true positive does not leak thinking text into failure message
  const mixedRes = rt.mapStopReason({
    model: 'ads-flash',
    stopReason: 'stop',
    content: [
      { type: 'thinking', thinking: 'internal chain of thought MUST NOT LEAK' },
      { type: 'text', text: '<｜DSML｜invoke name="shell">' },
    ],
  }, 128000);
  assert.equal(mixedRes.kind, 'error');
  assert.equal(mixedRes.failure.code, 'EMPTY_RESPONSE');
  assert.doesNotMatch(mixedRes.failure.message, /MUST NOT LEAK/);

  // toStreamChunks end-to-end streaming path yields flat finish.reason
  async function* fakeEvents() {
    yield {
      type: 'done',
      message: {
        model: 'ads-flash',
        usage: {},
        stopReason: 'stop',
        content: [{ type: 'text', text: '<\uFFFD\uFFFD\uFFFDDSML\uFFFD\uFFFD\uFFFDinvoke name="bash">' }],
      },
    };
  }
  const emitted = [];
  for await (const chunk of rt.toStreamChunks(fakeEvents(), 128000)) emitted.push(chunk);
  const finishChunk = emitted.find((c) => c.type === 'finish');
  assert.equal(finishChunk.reason.kind, 'error');
  assert.equal(finishChunk.reason.failure.code, 'EMPTY_RESPONSE');
  assert.equal(finishChunk.reason.failure.kind, undefined);

  // True negatives (zero false positives incl. nested 4-backtick fence, tilde fence, multi-line inline code, JSX/XML case sensitivity)
  for (const sample of [
    'In XML, wrap definitions in <toolset> tags.',
    'Use <parameters> to document CLI flags.',
    'Rename <parameterName> in the schema.',
    'Render the <Tools /> component inside the sidebar.',
    'List functions inside <TOOLS> tags.',
    'Use <Parameter name="id" /> in the XML doc comment.',
    'Never emit raw `<DSML>` tokens in prose.',
    'Example:\n```xml\n<｜DSML｜invoke name="bash">\n<tools>\n```',
    '````markdown\n```xml\n<｜DSML｜invoke name="bash">\n```\n````',
    '~~~xml\n<｜DSML｜invoke name="bash">\n~~~',
    'Inline example `<｜DSML｜invoke name="bash">` explained here.',
    'Example `note <｜DSML｜invoke\nname="bash">` here',
    'Literal regex prefix |<｜DSML｜invoke> in docs.',
    'a'.repeat(4001) + '<｜DSML｜invoke name="bash">',
    '   ',
  ]) {
    assert.equal(rt.looks([{ type: 'text', text: sample }]), false, `unexpected match for ${JSON.stringify(sample)}`);
  }

  // Blocks with toolCall / other types must never trigger
  assert.equal(rt.looks([{ type: 'text', text: '<tools>' }, { type: 'toolCall', id: '1', name: 'x', arguments: {} }]), false);
  // Pure thinking still falls through to A4 reasoning-only branch
  const reasoningOnly = rt.mapStopReason({ model: 'ads-flash', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'only thought' }] }, 128000);
  assert.equal(reasoningOnly.kind, 'error');
  assert.equal(reasoningOnly.failure.code, 'EMPTY_RESPONSE');
  assert.match(reasoningOnly.failure.message, /\(reasoning only\)/);

  // Normal stop reasons remain untouched
  assert.equal(rt.mapStopReason({ model: 'm', stopReason: 'stop', content: [{ type: 'text', text: 'hello' }] }, 128000).kind, 'stop');
  assert.equal(rt.mapStopReason({ model: 'm', stopReason: 'stop', content: [] }, 128000).failure.code, 'EMPTY_RESPONSE');
  assert.equal(rt.mapStopReason({ model: 'm', stopReason: 'length', content: [] }, 128000).kind, 'max-tokens');
  assert.equal(rt.mapStopReason({ model: 'm', stopReason: 'toolUse', content: [] }, 128000).kind, 'tool-calls');
  assert.equal(rt.mapStopReason({ model: 'm', stopReason: 'aborted', errorMessage: 'cancel' }, 128000).kind, 'aborted');
  assert.equal(rt.mapStopReason({ model: 'm', stopReason: 'error', errorMessage: 'boom' }, 128000).kind, 'error');
});

test('A18b sanitizer: handles U+FFFD (single/multi), strips control/bidi, prevents surrogate-pair splitting, caps at 160 code points', () => {
  const rt = loadPiAiRuntime(patchSource(makePiAiFixture()).output);

  const ufffd = rt.fail({}, '<\uFFFD\uFFFD\uFFFDDSML\uFFFD\uFFFD\uFFFDfunction_calls>').message;
  assert.match(ufffd, /\[DSML_TAG: function_calls\]/);
  assert.doesNotMatch(ufffd, /<\uFFFD/);

  const bidi = rt.san('<｜DSML｜invoke>\u001b[31m\u0007\u202e');
  assert.equal(bidi, '[DSML_TAG: invoke][31m');

  const expanded = rt.san('\uFFFD'.repeat(80));
  assert.equal(Array.from(expanded).length, 160);

  // Emoji surrogate pair right at code-point boundary 160 must remain well-formed UTF-16
  const withEmoji = rt.san('x'.repeat(159) + '🚀' + 'tail');
  assert.equal(Array.from(withEmoji).length, 160);
  assert.ok(withEmoji.endsWith('🚀'));
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(withEmoji), false);

  // Empty/non-string inputs still produce a valid non-empty failure message
  assert.equal(rt.fail({}, '').message, MARK_MSG);
  assert.equal(rt.fail({}, null).message, MARK_MSG);
});

test('A19 / A20 / A21 compatibility regression with fixed A18 v2', () => {
  const iso = setupIsolatedHome();
  try {
    fs.writeFileSync(iso.piAiPath, makePiAiFixture(), 'utf8');
    fs.writeFileSync(iso.llmPath, makeLlmFixture(), 'utf8');

    assert.equal(runScript(A18_SCRIPT, [], iso.env).status, 0);
    assert.equal(runScript(A20_SCRIPT, [], iso.env).status, 0);
    assert.equal(runScript(A18_SCRIPT, ['--check'], iso.env).status, 0);
    assert.equal(runScript(A20_SCRIPT, ['--check'], iso.env).status, 0);
    assert.equal(runScript(A19_SCRIPT, [], iso.env).status, 0);
    assert.equal(runScript(A19_SCRIPT, ['--check'], iso.env).status, 0);
    assert.equal(runScript(A21_SCRIPT, [], iso.env).status, 0);
    assert.equal(runScript(A21_SCRIPT, ['--check'], iso.env).status, 0);

    const piAi = loadPiAiRuntime(fs.readFileSync(iso.piAiPath, 'utf8'));
    const llm = loadLlmRuntime(fs.readFileSync(iso.llmPath, 'utf8'));
    const reason = piAi.mapStopReason({
      model: 'ads-flash',
      stopReason: 'stop',
      content: [{ type: 'text', text: '<｜DSML｜invoke name="bash">' }],
    }, 128000);
    assert.equal(reason.kind, 'error');
    assert.equal(reason.failure.code, 'EMPTY_RESPONSE');

    const err = llm.LlmError.fromFailure(reason.failure);
    assert.equal(err.code, 'EMPTY_RESPONSE');
    assert.equal(llm.warnings.length, 0, 'A19 empty-message guard must not fire for valid flat A18 failure');
    const chunk = llm.adapterFailureChunk(err);
    assert.equal(chunk.reason.kind, 'error');
    assert.equal(chunk.reason.failure.code, 'EMPTY_RESPONSE');
    assert.equal(chunk.reason.failure.message, reason.failure.message);
  } finally {
    iso.cleanup();
  }
});
