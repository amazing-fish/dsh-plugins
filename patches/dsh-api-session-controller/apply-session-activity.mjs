#!/usr/bin/env node
/**
 * apply-session-activity.mjs — A8: Count scheduled & goal deliveries as Session activity.
 *
 * Two anchored targets (3 hunks total) in the installed @deepseek-ai/dsh:
 *   1. `node_modules/@deepseek-ai/dsh-session-query/lib/index.js`
 *      - `lastPromptAt` — include `schedule` and `goal` alongside `user`
 *      - `stateVersion` — bump 1 -> 3 to invalidate cached rows folded before the patch
 *   2. `node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js`
 *      - `api-session/activity` — emit live activity for `user`, `schedule`, and `goal`
 *
 * Explicit boundary: `continuation.ts` (`A8-admitted`) governs manual continuation
 * eligibility rather than sidebar recency and is deliberately NOT modified here.
 *
 * Hardening (Issue #34 / A8-R1):
 *   1) Strict exact-code `--check`: rejects Tab-comment marker-only fake greens,
 *      `stateVersion: 2`, and `schedule`-only predicates without `goal`; detects
 *      `PATCHED` / `LEGACY` / `PENDING` / `CONFLICT` / `MARKER_ONLY` / `MISSING` /
 *      `AMBIGUOUS*(n)` with cross-hunk marker isolation and per-hunk LF/CRLF matching.
 *   2) Cross-package two-phase atomic commit & rollback: preflights BOTH targets in
 *      memory (parse, UTF-8 fatal + BOM-preserving decode, writability, backup checks),
 *      stages temp files via `openSync(O_CREAT|O_EXCL)`, creates new
 *      `.pristine-session-activity` backups only for fully `PENDING` files, then
 *      renames atomically (breaking pnpm hard links) with rollback on partial failure.
 *   3) Real `--revert`: requires valid regular-file `.pristine-session-activity`
 *      backups for BOTH targets before touching either file.
 *   4) Fail-closed CLI: explicit `--dsh-root <dir>` never falls back silently to
 *      global installs; auto-detection requires both targets under the same root.
 *
 * Usage:
 *   node apply-session-activity.mjs [--dsh-root <dir>]
 *   node apply-session-activity.mjs --check [--dsh-root <dir>]
 *   node apply-session-activity.mjs --revert [--dsh-root <dir>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CANONICAL_MARK = '2026-12-12 local patch: schedule/goal counts as activity';
const OLD_MARK = '2026-10-26 local patch: schedule/goal counts as activity';
const BASE_MARKERS = [CANONICAL_MARK, OLD_MARK];

export const QUERY_REL = 'node_modules/@deepseek-ai/dsh-session-query/lib/index.js';
export const CONTROL_REL = 'node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js';
export const BACKUP_SUFFIX = '.pristine-session-activity';

const RAW_TARGETS = [
  {
    id: 'session-query',
    rel: QUERY_REL,
    hunks: [
      {
        label: 'lastPromptAt',
        from: '\tconst lastPromptAt = event.type === "user/message" && event.data.source.kind === "user" ? event.time : state.lastPromptAt;',
        legacyLineForms: [
          '\tconst lastPromptAt = event.type === "user/message" && (event.data.source.kind === "user" || event.data.source.kind === "schedule") ? event.time : state.lastPromptAt;',
          '\tconst lastPromptAt = event.type === "user/message" && (event.data.source.kind === "user" || event.data.source.kind === "schedule" || event.data.source.kind === "goal") ? event.time : state.lastPromptAt;',
        ],
        newLine: '\tconst lastPromptAt = event.type === "user/message" && (event.data.source.kind === "user" || event.data.source.kind === "schedule" || event.data.source.kind === "goal") ? event.time : state.lastPromptAt;',
      },
      {
        label: 'stateVersion',
        from: '\tstateVersion: 1\n};\n//#endregion\n//#region lib/types/observation.js',
        legacyLineForms: [
          '\tstateVersion: 2\n};\n//#endregion\n//#region lib/types/observation.js',
          '\tstateVersion: 3\n};\n//#endregion\n//#region lib/types/observation.js',
        ],
        newLine: '\tstateVersion: 3\n};\n//#endregion\n//#region lib/types/observation.js',
      },
    ],
  },
  {
    id: 'session-controller',
    rel: CONTROL_REL,
    hunks: [
      {
        label: 'api-session/activity',
        from: '\t\t\t\tif (event.type !== "user/message" || event.data.source.kind !== "user") return;',
        legacyLineForms: [
          '\t\t\t\tif (event.type !== "user/message" || event.data.source.kind !== "user" && event.data.source.kind !== "schedule") return;',
          '\t\t\t\tif (event.type !== "user/message" || (event.data.source.kind !== "user" && event.data.source.kind !== "schedule")) return;',
          '\t\t\t\tif (event.type !== "user/message" || (event.data.source.kind !== "user" && event.data.source.kind !== "schedule" && event.data.source.kind !== "goal")) return;',
        ],
        newLine: '\t\t\t\tif (event.type !== "user/message" || (event.data.source.kind !== "user" && event.data.source.kind !== "schedule" && event.data.source.kind !== "goal")) return;',
      },
    ],
  },
];

function buildHunk(hunk) {
  const indent = hunk.newLine.match(/^[\t ]*/)[0];
  const [newHead, ...tail] = hunk.newLine.split('\n');
  const [fromHead] = hunk.from.split('\n');
  const comment = `${indent}/* ${CANONICAL_MARK} (${hunk.label}) */`;
  const allComments = BASE_MARKERS.flatMap((mark) => [
    `${indent}/* ${mark} (${hunk.label}) */`,
    `${indent}/* ${mark} */`,
  ]);
  const specificMarkers = BASE_MARKERS.map((mark) => `/* ${mark} (${hunk.label}) */`);
  const to = [comment, newHead, ...tail].join('\n');

  const legacyBlockSet = new Set();
  const blockForms = [fromHead, ...hunk.legacyLineForms.map((f) => f.split('\n')[0])];
  for (const markComment of allComments) {
    for (const lineHead of blockForms) {
      const candidate = [markComment, lineHead, ...tail].join('\n');
      if (candidate !== to) legacyBlockSet.add(candidate);
    }
  }
  // Longer blocks first so prefixes never shadow longer legacy forms
  const legacyBlocks = [...legacyBlockSet].sort((a, b) => b.length - a.length);
  const legacyBareLines = [...new Set(hunk.legacyLineForms)].sort((a, b) => b.length - a.length);

  return {
    label: hunk.label,
    from: hunk.from,
    to,
    comment,
    specificMarkers,
    legacyBlocks,
    legacyBareLines,
  };
}

export const TARGETS = RAW_TARGETS.map((target) => ({
  ...target,
  hunks: target.hunks.map(buildHunk),
}));

export function parseCliArgs(argv) {
  let checkOnly = false;
  let revert = false;
  let dshRoot;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--revert') {
      revert = true;
    } else if (arg === '--dsh-root') {
      if (dshRoot !== undefined) return { error: 'ERROR: --dsh-root specified more than once' };
      const value = argv[++i];
      if (!value || value.startsWith('-')) {
        return { error: 'ERROR: --dsh-root requires a directory path' };
      }
      dshRoot = path.resolve(value);
    } else {
      return { error: `ERROR: unknown argument: ${arg}` };
    }
  }

  if (checkOnly && revert) {
    return { error: 'ERROR: --check and --revert cannot be combined' };
  }

  return { checkOnly, revert, dshRoot };
}

function candidateRoots() {
  const out = [];
  if (process.env.DSH_ROOT) out.push(path.resolve(process.env.DSH_ROOT));
  try {
    const root = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (root) out.push(path.join(root, '@deepseek-ai', 'dsh'));
  } catch {
    // npm not on PATH
  }
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh'));
  out.push(path.join(os.homedir(), 'npm-global', 'node_modules', '@deepseek-ai', 'dsh'));
  out.push('/usr/local/lib/node_modules/@deepseek-ai/dsh');
  return [...new Set(out)];
}

function makeMaskToken(src) {
  let token = '__A8_MASK__';
  while (src.includes(token)) {
    token += crypto.randomBytes(4).toString('hex');
  }
  return token;
}

function countAndMaskEol(src, lfPattern, token) {
  const crlfPattern = lfPattern.replace(/\n/g, '\r\n');
  let rem = src;
  let lf = 0;
  let crlf = 0;

  if (crlfPattern !== lfPattern) {
    const partsCrlf = rem.split(crlfPattern);
    crlf = partsCrlf.length - 1;
    if (crlf > 0) rem = partsCrlf.join(token);
  }
  const partsLf = rem.split(lfPattern);
  lf = partsLf.length - 1;
  if (lf > 0) rem = partsLf.join(token);

  return { lf, crlf, total: lf + crlf, rem };
}

function detectSurroundingCrlf(src, lfPattern) {
  const idx = src.indexOf(lfPattern);
  if (idx === -1) return false;
  if (src.slice(idx + lfPattern.length, idx + lfPattern.length + 2) === '\r\n') return true;
  if (idx >= 2 && src.slice(idx - 2, idx) === '\r\n') return true;
  return false;
}

function maskOnly(src, lfPattern, token) {
  const crlfPattern = lfPattern.replace(/\n/g, '\r\n');
  let rem = src;
  if (crlfPattern !== lfPattern) rem = rem.split(crlfPattern).join(token);
  return rem.split(lfPattern).join(token);
}

export function inspectFile(rawSrc, target) {
  const token = makeMaskToken(rawSrc);
  const perHunkRaw = [];
  let fileMasked = rawSrc;

  for (const hunk of target.hunks) {
    let rem = rawSrc;
    const toRes = countAndMaskEol(rem, hunk.to, token);
    rem = toRes.rem;

    const legacyMatches = [];
    for (const pattern of hunk.legacyBlocks) {
      const m = countAndMaskEol(rem, pattern, token);
      if (m.total > 0) {
        legacyMatches.push({ pattern, lf: m.lf, crlf: m.crlf, total: m.total, isBlock: true });
        rem = m.rem;
      }
    }
    for (const pattern of hunk.legacyBareLines) {
      const m = countAndMaskEol(rem, pattern, token);
      if (m.total > 0) {
        legacyMatches.push({ pattern, lf: m.lf, crlf: m.crlf, total: m.total, isBlock: false });
        rem = m.rem;
      }
    }

    const fromRes = countAndMaskEol(rem, hunk.from, token);
    rem = fromRes.rem;

    // Mask matched blocks of this hunk from the file-level remainder so sibling hunks
    // sharing the base marker prefix do not falsely report MARKER_ONLY when missing.
    fileMasked = maskOnly(fileMasked, hunk.to, token);
    for (const lm of legacyMatches) {
      if (lm.isBlock) fileMasked = maskOnly(fileMasked, lm.pattern, token);
    }

    perHunkRaw.push({ hunk, toRes, legacyMatches, fromRes });
  }

  const results = perHunkRaw.map(({ hunk, toRes, legacyMatches, fromRes }) => {
    const legacyTotal = legacyMatches.reduce((sum, m) => sum + m.total, 0);
    const presentKinds = (toRes.total > 0 ? 1 : 0) + (legacyTotal > 0 ? 1 : 0) + (fromRes.total > 0 ? 1 : 0);
    const specificStray = hunk.specificMarkers.some((m) => fileMasked.includes(m));
    const anyStrayMarker = specificStray || BASE_MARKERS.some((m) => fileMasked.includes(m));

    if (presentKinds > 1) {
      return { id: hunk.label, state: 'CONFLICT' };
    }
    if (toRes.total === 1) {
      return { id: hunk.label, state: specificStray ? 'CONFLICT' : 'PATCHED' };
    }
    if (toRes.total > 1) {
      return { id: hunk.label, state: `AMBIGUOUS_PATCHED(${toRes.total})` };
    }
    if (legacyTotal === 1) {
      if (specificStray) return { id: hunk.label, state: 'CONFLICT' };
      const lm = legacyMatches[0];
      return {
        id: hunk.label,
        state: 'LEGACY',
        matchedPattern: lm.pattern,
        useCrlf: lm.crlf === 1 || (!lm.pattern.includes('\n') && detectSurroundingCrlf(rawSrc, lm.pattern)),
      };
    }
    if (legacyTotal > 1) {
      return { id: hunk.label, state: `AMBIGUOUS_LEGACY(${legacyTotal})` };
    }
    if (fromRes.total === 1) {
      if (specificStray) return { id: hunk.label, state: 'CONFLICT' };
      return {
        id: hunk.label,
        state: 'PENDING',
        useCrlf: fromRes.crlf === 1 || (!hunk.from.includes('\n') && detectSurroundingCrlf(rawSrc, hunk.from)),
      };
    }
    if (fromRes.total > 1) {
      return { id: hunk.label, state: `AMBIGUOUS(${fromRes.total})` };
    }
    if (anyStrayMarker) {
      return { id: hunk.label, state: 'MARKER_ONLY' };
    }
    return { id: hunk.label, state: 'MISSING' };
  });

  return {
    allPatched: results.every((r) => r.state === 'PATCHED'),
    results,
  };
}

export function patchFile(rawSrc, target) {
  const before = inspectFile(rawSrc, target);

  if (before.allPatched) {
    return { status: 'already_patched', allPending: false, output: rawSrc, results: before.results };
  }

  const bad = before.results.filter((r) => r.state !== 'PATCHED' && r.state !== 'LEGACY' && r.state !== 'PENDING');
  if (bad.length > 0) {
    return {
      status: 'error',
      exitCode: 2,
      message: `${target.rel}: ${bad.length} hunk(s) could not be applied (${bad.map((b) => `${b.id}=${b.state}`).join(', ')}) — nothing written.`,
      results: before.results,
    };
  }

  const allPending = before.results.every((r) => r.state === 'PENDING');
  const hadLegacy = before.results.some((r) => r.state === 'LEGACY');

  let out = rawSrc;
  const applied = [];
  for (const r of before.results) {
    const hunk = target.hunks.find((h) => h.label === r.id);
    if (r.state === 'PENDING') {
      const match = countAndMaskEol(out, hunk.from, '');
      if (match.total !== 1) {
        return {
          status: 'error',
          exitCode: 2,
          message: `sanity: anchor "${target.rel}:${hunk.label}" changed count during apply (${match.total}) — nothing written.`,
          results: before.results,
        };
      }
      const useCrlf = match.crlf === 1 || (!hunk.from.includes('\n') && detectSurroundingCrlf(out, hunk.from));
      const needle = match.crlf === 1 ? hunk.from.replace(/\n/g, '\r\n') : hunk.from;
      const replacement = useCrlf ? hunk.to.replace(/\n/g, '\r\n') : hunk.to;
      out = out.replace(needle, () => replacement);
      applied.push({ id: r.id, state: 'APPLIED' });
    } else if (r.state === 'LEGACY') {
      const match = countAndMaskEol(out, r.matchedPattern, '');
      if (match.total !== 1) {
        return {
          status: 'error',
          exitCode: 2,
          message: `sanity: legacy anchor "${target.rel}:${hunk.label}" changed count during upgrade (${match.total}) — nothing written.`,
          results: before.results,
        };
      }
      const useCrlf = match.crlf === 1 || (!r.matchedPattern.includes('\n') && detectSurroundingCrlf(out, r.matchedPattern));
      const needle = match.crlf === 1 ? r.matchedPattern.replace(/\n/g, '\r\n') : r.matchedPattern;
      const replacement = useCrlf ? hunk.to.replace(/\n/g, '\r\n') : hunk.to;
      out = out.replace(needle, () => replacement);
      applied.push({ id: r.id, state: 'UPGRADED' });
    } else {
      applied.push({ id: r.id, state: r.state });
    }
  }

  const after = inspectFile(out, target);
  if (!after.allPatched) {
    return {
      status: 'error',
      exitCode: 3,
      message: `sanity: post-edit check failed for ${target.rel} — nothing written.`,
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

function stageTempFileSync(filePath, content, mode) {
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
    return tmpPath;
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

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup errors during rollback
  }
}

function resolveInstallRoot(explicitRoot) {
  if (explicitRoot !== undefined) {
    const missing = TARGETS.filter((t) => !fs.existsSync(path.join(explicitRoot, t.rel))).map((t) => t.rel);
    if (missing.length > 0) {
      return { error: `ERROR: --dsh-root ${explicitRoot} is missing: ${missing.join(', ')}` };
    }
    return { root: explicitRoot };
  }

  for (const root of candidateRoots()) {
    if (TARGETS.every((t) => fs.existsSync(path.join(root, t.rel)))) {
      return { root };
    }
  }
  return { error: 'ERROR: cannot locate a single @deepseek-ai/dsh root containing both A8 targets; pass --dsh-root <dir>' };
}

function resolveTargetFile(filePath) {
  let realPath;
  let stat;
  try {
    realPath = fs.realpathSync(filePath);
    stat = fs.statSync(realPath);
  } catch (err) {
    return { error: `ERROR: cannot access target ${filePath}: ${err.message}` };
  }
  if (!stat.isFile()) {
    return { error: `ERROR: target is not a regular file -> ${filePath}` };
  }
  return {
    realPath,
    mode: stat.mode & 0o777,
    nlink: stat.nlink,
    pristine: realPath + BACKUP_SUFFIX,
  };
}

function checkWritable(item) {
  try {
    fs.accessSync(item.realPath, fs.constants.W_OK);
    fs.accessSync(path.dirname(item.realPath), fs.constants.W_OK);
    return null;
  } catch (err) {
    return `ERROR: target or directory is not writable (${item.realPath}): ${err.message}`;
  }
}

function commitStagedPlan(writes) {
  const staged = [];
  try {
    for (const w of writes) {
      const tmpPath = stageTempFileSync(w.realPath, w.content, w.mode);
      staged.push({ ...w, tmpPath });
    }
  } catch (err) {
    for (const s of staged) safeUnlink(s.tmpPath);
    return { error: `ERROR: staging failed — nothing modified: ${err.message}` };
  }

  const createdBackups = [];
  try {
    for (const s of staged) {
      if (s.createBackup) {
        createExclusiveFileSync(s.pristine, s.rawBuf, s.mode);
        createdBackups.push(s.pristine);
      }
    }
  } catch (err) {
    for (const s of staged) safeUnlink(s.tmpPath);
    for (const b of createdBackups) safeUnlink(b);
    return { error: `ERROR: backup creation failed — nothing modified: ${err.message}` };
  }

  const committed = [];
  for (let i = 0; i < staged.length; i++) {
    const s = staged[i];
    try {
      fs.renameSync(s.tmpPath, s.realPath);
      committed.push(s);
    } catch (err) {
      for (let j = i; j < staged.length; j++) safeUnlink(staged[j].tmpPath);
      const rollbackErrors = [];
      for (const done of committed.reverse()) {
        try {
          const rbTmp = stageTempFileSync(done.realPath, done.rawBuf, done.mode);
          fs.renameSync(rbTmp, done.realPath);
        } catch (rbErr) {
          rollbackErrors.push(`${done.realPath}: ${rbErr.message}`);
        }
      }
      if (rollbackErrors.length === 0) {
        for (const b of createdBackups) safeUnlink(b);
        return { error: `ERROR: commit failed on ${s.realPath} (${err.message}); rolled back all targets.` };
      }
      return {
        error: `ERROR: commit failed on ${s.realPath} (${err.message}); rollback incomplete for: ${rollbackErrors.join('; ')} (backups retained).`,
      };
    }
  }

  return { ok: true, committed };
}

export function main(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.error) {
    console.error(parsed.error);
    return 1;
  }

  const located = resolveInstallRoot(parsed.dshRoot);
  if (located.error) {
    console.error(located.error);
    return 1;
  }

  const resolved = [];
  for (const target of TARGETS) {
    const info = resolveTargetFile(path.join(located.root, target.rel));
    if (info.error) {
      console.error(info.error);
      return 1;
    }
    resolved.push({ target, ...info });
  }

  if (parsed.revert) {
    const revertWrites = [];
    for (const item of resolved) {
      const bak = inspectBackupPath(item.pristine);
      if (bak.error) {
        console.error(bak.error);
        return 1;
      }
      if (!bak.exists) {
        console.error(`ERROR: no pristine backup at ${item.pristine} — refusing cross-package revert; nothing written`);
        return 1;
      }
      const writableErr = checkWritable(item);
      if (writableErr) {
        console.error(writableErr);
        return 1;
      }
      revertWrites.push({
        ...item,
        rawBuf: fs.readFileSync(item.realPath),
        content: fs.readFileSync(item.pristine),
        createBackup: false,
      });
    }

    const res = commitStagedPlan(revertWrites);
    if (res.error) {
      console.error(res.error);
      return 1;
    }
    for (const c of res.committed) {
      if (c.nlink > 1) {
        console.log(`INFO: ${c.target.rel} had ${c.nlink} hard links; atomic rename broke the link so other linked copies (e.g. pnpm store) remain untouched.`);
      }
      console.log(`REVERTED ${c.realPath} from ${c.pristine}`);
    }
    return 0;
  }

  const decoded = [];
  for (const item of resolved) {
    const rawBuf = fs.readFileSync(item.realPath);
    let rawSrc;
    try {
      rawSrc = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBuf);
    } catch (err) {
      console.error(`ERROR: target is not valid UTF-8 (${err.message}) -> ${item.realPath}`);
      return 1;
    }
    decoded.push({ ...item, rawBuf, rawSrc });
  }

  if (parsed.checkOnly) {
    let total = 0;
    let patched = 0;
    for (const item of decoded) {
      const inspection = inspectFile(item.rawSrc, item.target);
      console.log(`target: ${item.realPath}`);
      for (const r of inspection.results) {
        total++;
        if (r.state === 'PATCHED') patched++;
        console.log(`  ${r.id.padEnd(22)} ${r.state}`);
      }
    }
    const ok = patched === total;
    console.log(
      ok
        ? `ALL PATCHED (${patched}/${total})`
        : `NOT FULLY PATCHED: ${patched}/${total} in place, ${total - patched} pending (dry-run: nothing written)`,
    );
    return ok ? 0 : 1;
  }

  const plans = decoded.map((item) => ({
    ...item,
    result: patchFile(item.rawSrc, item.target),
  }));

  for (const p of plans) {
    console.log(`target: ${p.realPath}`);
    for (const r of p.result.results) console.log(`  ${r.id.padEnd(22)} ${r.state}`);
  }

  const errors = plans.filter((p) => p.result.status === 'error');
  if (errors.length > 0) {
    for (const e of errors) console.error('\n' + e.result.message);
    return errors[0].result.exitCode;
  }

  const toWrite = plans.filter((p) => p.result.status !== 'already_patched');
  if (toWrite.length === 0) {
    const total = plans.reduce((sum, p) => sum + p.result.results.length, 0);
    console.log(`ALREADY_PATCHED (${total}/${total})`);
    return 0;
  }

  const stagedWrites = [];
  for (const p of toWrite) {
    const writableErr = checkWritable(p);
    if (writableErr) {
      console.error(writableErr);
      return 1;
    }

    const bak = inspectBackupPath(p.pristine);
    let createBackup = false;
    let backupNote;
    let backupWarn = null;

    if (p.result.allPending) {
      if (bak.error) {
        console.error(bak.error);
        return 1;
      }
      if (!bak.exists) {
        createBackup = true;
        backupNote = `pristine -> ${p.pristine}`;
      } else {
        if (!fs.readFileSync(p.pristine).equals(p.rawBuf)) {
          backupWarn = `WARN: existing backup differs from current target; preserving backup -> ${p.pristine}`;
        }
        backupNote = `pristine backup preserved -> ${p.pristine}`;
      }
    } else if (bak.error) {
      backupWarn = `WARN: ${bak.error}; leaving backup untouched`;
      backupNote = `pristine backup untouched (inspection error) -> ${p.pristine}`;
    } else if (bak.exists) {
      backupNote = `pristine backup preserved -> ${p.pristine}`;
    } else {
      backupWarn = `WARN: ${p.target.rel} was not pristine; skipping backup creation -> ${p.pristine}`;
      backupNote = `pristine backup NOT created (target was not pristine) -> ${p.pristine}`;
    }

    stagedWrites.push({
      ...p,
      content: p.result.output,
      createBackup,
      backupNote,
      backupWarn,
    });
  }

  const commit = commitStagedPlan(stagedWrites);
  if (commit.error) {
    console.error(commit.error);
    return 1;
  }

  for (const c of commit.committed) {
    if (c.backupWarn) console.warn(c.backupWarn);
    if (c.nlink > 1) {
      console.log(`INFO: ${c.target.rel} had ${c.nlink} hard links; atomic rename broke the link so other linked copies (e.g. pnpm store) remain untouched.`);
    }
    const verb = c.result.status === 'upgraded' ? 'UPGRADED' : c.result.status === 'repaired' ? 'REPAIRED' : 'WRITTEN';
    console.log(`\n${verb} ${c.realPath}`);
    console.log(c.backupNote);
  }
  console.log('\nRestart `dsh web` for the host half to load the changes.');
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
