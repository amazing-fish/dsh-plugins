#!/usr/bin/env node
/**
 * apply-a5-summary-compat-rc4.mjs — A⑤ v0→v1 迁移器 summary 兼容（rc.4 上游改写了锚点）
 *
 * 0.3.0-rc.4 的上游形态：
 *   if (form === "notice") stringValue(source["summary"], `${label} summary`);
 *   else if (source["summary"] !== void 0) throw new SessionFormatError(`${label} summary requires notice form`);
 * 语义修改：把这两行替换成 alpha.3 的宽松形态（任何 form 下 summary 允许出现，只校验是字符串）。
 *
 * 用法：
 *   node apply-a5-summary-compat-rc4.mjs [--check] [--dsh-root <dir>]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const ri = args.indexOf('--dsh-root');
const root = ri >= 0 && args[ri + 1] ? args[ri + 1] : path.join(os.homedir(), 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');
const file = path.join(root, 'node_modules', '@deepseek-ai', 'dsh-session-format-v0-to-v1', 'lib', 'index.js');
if (!fs.existsSync(file)) { console.error('ERROR: target not found -> ' + file); process.exit(2); }
let src = fs.readFileSync(file, 'utf8');

const MARK = 'v0 summary outside notice form is tolerated';
const N1 = '\tif (form === "notice") stringValue(source["summary"], `${label} summary`);';
const N2 = '\telse if (source["summary"] !== void 0) throw new SessionFormatError(`${label} summary requires notice form`);';
const P1 = '\t/* 2026-12-02 local patch: ' + MARK + ' */';
const P2 = '\tif (source["summary"] !== void 0) stringValue(source["summary"], `${label} summary`);';

const patched = src.includes(MARK) || src.includes(P2);
if (CHECK) { console.log(patched ? 'PATCHED' : 'NOT PATCHED'); process.exit(patched ? 0 : 1); }
if (patched) { console.log('ALREADY PATCHED -> ' + file); process.exit(0); }
const c1 = src.split(N1).length - 1;
const c2 = src.split(N2).length - 1;
if (c1 !== 1 || c2 !== 1) { console.error('ERROR: anchor count N1=' + c1 + ' N2=' + c2 + ' (expected 1/1), nothing written'); process.exit(3); }
src = src.replace(N1, P1 + '\n' + P2);
src = src.replace(N2 + '\n', '');
fs.writeFileSync(file, src, 'utf8');
console.log('PATCHED -> ' + file);
