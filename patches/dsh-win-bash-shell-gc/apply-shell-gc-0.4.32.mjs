#!/usr/bin/env node
// apply-win-bash-shell-gc.mjs — 修复 @linxin666/dsh-win-bash「子代理 shell 永不释放」+ 闲置回收
//
// 背景（2026-11-13 实测）：
//   ShellRegistry 以 **agent 对象**为 key 建 shell，释放只挂在 `agent/disposed` 一个事件上。
//   而 core 的 agent/disposed 语义是「**calling fiber 被 dispose** 时发出」，子代理跑完只会
//   产生 stopReason，agent 对象不销毁 → shell 永挂。
//   实证：19 个 runner 起始时刻与子代理会话一一对应，最老 27.8h，合计 ~522 MB。
//
// 版本谱系：
//   0.4.8  —— 首版移植（2026-11-13，锚点 4/4 命中）
//   0.4.18 —— 上游加了 shell 私有 `temp` 字段（#1995 TEMP 目录回收），A1 锚点需带上 temp；
//             仍**没有**闲置回收（sweepIdle/lastUsedAt/IDLE_MS 全 0 命中），故本补丁不退役。
//   0.4.19 —— 锚点 4/4 原样命中，零移植。
//   0.4.22 —— 重打（6 锚点命中，租约单测 PASS）。
//   0.4.32 —— 上游把 run() 拆成 run + runSerialized（串行队列在 run，执行体在
//             runSerialized）；sweepIdle 插入点随之改为 runSerialized 方法结尾。
//             A1/A2/A4/A5 及 FIN 锚点改版适配 0.4.32（见下）；旧脚本报
//             `anchor "sweepIdle(lease-aware)" matched 0 times`。
//
// v1 -> v2（2026-11-14，本文件即 v2）：
//   v1 只看「上一条命令完成时间」。若命令跑得比 DSH_WIN_BASH_IDLE_MS 还久，另一个 owner 的
//   ensure() 触发 sweep 就会把**仍在执行**的 shell 当闲置回收 → 误杀在跑的命令。
//   v2 增加**执行租约**：run() 在首个 await 之前取租约（activeRuns++），finally 释放；
//   sweepIdle 跳过 activeRuns>0 的 shell；且每次异步终止后复查 shell 身份与租约，避免
//   已替换的 shell 记录被旧引用改回 lastUsedAt。
//
// 用法：
//   node apply-win-bash-shell-gc.mjs            # 应用（幂等：已含补丁则跳过）
//   node apply-win-bash-shell-gc.mjs --check    # 只检查，不写入
//   node apply-win-bash-shell-gc.mjs --revert   # 还原（需同目录 .pristine-shell-gc 备份）
'use strict';
import fs from 'fs';
import path from 'path';
import os from 'os';

const TARGET = path.join(
  os.homedir(),
  '.dsh', 'profiles', 'web', 'node_modules',
  '@linxin666', 'dsh-win-bash', 'lib', 'index.js'
);
const MARK = 'DSH_WIN_BASH_IDLE_MS';
const PRISTINE = TARGET + '.pristine-shell-gc';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const revert = args.includes('--revert');

if (!fs.existsSync(TARGET)) {
  console.error('ERROR: target not found -> ' + TARGET);
  process.exit(1);
}

if (revert) {
  if (!fs.existsSync(PRISTINE)) {
    console.error('ERROR: no pristine backup at ' + PRISTINE);
    process.exit(1);
  }
  fs.copyFileSync(PRISTINE, TARGET);
  console.log('REVERTED from ' + PRISTINE);
  process.exit(0);
}

let src = fs.readFileSync(TARGET, 'utf8');

const VMARK = [
  'B13 active-run lease v2',
  'Recheck identity and active leases after every asynchronous termination',
];
const vPresent = VMARK.map((m) => src.includes(m));

if (checkOnly) {
  const base = src.includes(MARK);
  for (const [i, m] of VMARK.entries()) console.log('  ' + (vPresent[i] ? 'OK     ' : 'MISSING') + ' ' + m);
  console.log('  ' + (base ? 'OK     ' : 'MISSING') + ' ' + MARK);
  const all = vPresent.every(Boolean) && base;
  console.log(all ? 'ALL PATCHED (v2)' : 'NOT PATCHED (v2)');
  process.exit(all ? 0 : 1);
}

if (src.includes(MARK) && vPresent.every(Boolean)) {
  console.log('ALREADY_PATCHED (v2 markers present)');
  process.exit(0);
}
if (src.includes(MARK)) {
  console.error('ERROR: v1 patch detected (marker present, v2 markers absent).');
  console.error('       Run with --revert first to restore pristine, then re-apply.');
  process.exit(2);
}

// —— 锚点（每处在 pristine 中必命中 1 次）——
// A1：0.4.18+ 的 shell 记录带 temp 字段；0.4.8 无，用 A1n 回退
function shellRecord(withTemp) {
  return [
    '\t\tconst shell = {',
    '\t\t\thandle,',
    ...(withTemp ? ['\t\t\ttemp,'] : []),
    '\t\t\texited: false,',
    '\t\t\tcursor: {',
    '\t\t\t\tstdout: 0,',
    '\t\t\t\tstderr: 0',
    '\t\t\t},',
    '\t\t\texitCode: null',
    '\t\t};',
  ].join('\n');
}
const mkR1 = (a) =>
  a.replace(
    '\t\t\texitCode: null\n',
    '\t\t\texitCode: null,\n\t\t\tlastUsedAt: this.now(),\n\t\t\t/* B13 active-run lease v2: in-flight command count */\n\t\t\tactiveRuns: 0\n'
  );

const A1t = shellRecord(true);
const A1n = shellRecord(false);

const A2 = `	async ensure(owner, runtime, cwd, signal) {
		const existing = this.shells.get(owner);`;
const R2 = `	async ensure(owner, runtime, cwd, signal) {
		await this.sweepIdle(owner);
		const existing = this.shells.get(owner);`;

// A3：sweepIdle 方法插入点。
//   0.4.19–0.4.22 结构：...ensure 前是 handshake 的 JSDoc `@returns the live shell record.`
//   0.4.32 结构：ensure 前紧挨 runSerialized 的收尾（`\t\t}\n\t}\n\tasync ensure(...`）。
const SWEEP_BODY = `	/**
	 * Reclaim shells no command has used for DSH_WIN_BASH_IDLE_MS (default 30 min).
	 *
	 * The registry keys shells by the calling agent and releases them only on
	 * \`agent/disposed\`, which Cordis emits when the owning FIBER is disposed —
	 * a subagent that simply finishes never triggers it, so its shell outlives the
	 * work for hours (measured: 19 shells / 522 MB, oldest 27.8 h; upstream 0.4.19
	 * still ships no idle reclamation). Sweeping on ensure() bounds that leak without
	 * changing ownership semantics: the calling owner's shell is never touched, and
	 * a reclaimed shell costs one bash restart the next time its session needs it.
	 *
	 * B13 active-run lease v2: a shell with an in-flight command (activeRuns > 0) is
	 * never a victim. Idleness is measured from the last completed command, so a
	 * command that outlives DSH_WIN_BASH_IDLE_MS would otherwise be killed mid-run by
	 * another owner's sweep.
	 *
	 * @param keep - the owner whose shell must survive this sweep.
	 */
	async sweepIdle(keep) {
		if (this.shells.size === 0) return;
		const idleMs = Number(process.env.DSH_WIN_BASH_IDLE_MS || 1800000) || 1800000;
		const now = this.now();
		const victims = [];
		for (const [owner, shell] of [...this.shells]) {
			if (owner === keep) continue;
			if (shell.exited) { victims.push(owner); continue; }
			if (typeof shell.activeRuns === "number" && shell.activeRuns > 0) continue;
			const last = typeof shell.lastUsedAt === "number" ? shell.lastUsedAt : now;
			if (now - last >= idleMs) victims.push(owner);
		}
		if (victims.length === 0) return;
		for (const owner of victims) {
			const shell = this.shells.get(owner);
			this.shells.delete(owner);
			if (shell !== void 0) await terminate(shell, "idle reclamation");
		}
		this.ctx?.logger?.debug?.(\`win-bash: reclaimed \${victims.length} idle shell(s)\`);
	}
`;
const A3_old = `	* @returns the live shell record.
	*/
	async ensure(owner, runtime, cwd, signal) {`;
const R3_old = `	* @returns the live shell record.
	*/
` + SWEEP_BODY + `	async ensure(owner, runtime, cwd, signal) {`;
// 0.4.32：runSerialized 收尾 `\t\t}\n\t}\n\tasync ensure(`（for(;;) 闭合后紧接方法闭合）
const A3_new = `		}
	}
	async ensure(owner, runtime, cwd, signal) {`;
const R3_new = `		}
	}
` + SWEEP_BODY + `	async ensure(owner, runtime, cwd, signal) {`;

// A4：run() 取租约。租约必须在 enter 循环体**之前的同步段**取得：sweepIdle 只会在
// ensure()/其他命令的 await 边界运行，此处 activeRuns 已自增，故在跑命令不会被误回收。
const A4 = `		const shell = await this.ensure(owner, runtime, cwd, budget.signal);
		const marker = markerFor(randomUUID());`;
const R4 = `		const shell = await this.ensure(owner, runtime, cwd, budget.signal);
		/* B13 active-run lease v2: held for the whole command, released in the finally below */
		shell.activeRuns = (typeof shell.activeRuns === "number" ? shell.activeRuns : 0) + 1;
		try {
		const marker = markerFor(randomUUID());`;

// A5：run() 收尾——在完成结果分支里刷新 lastUsedAt 并复查身份/租约。
const A5 = `			if (frame.outcome !== void 0) {
				const result = complete(frame.outcome, stdout, stderr, budget);
				resume();
				return result;
			}`;
const R5 = `			if (frame.outcome !== void 0) {
				const result = complete(frame.outcome, stdout, stderr, budget);
				resume();
				/* Recheck identity and active leases after every asynchronous termination */
				if (this.shells.get(owner) === shell) shell.lastUsedAt = this.now();
				return result;
			}`;

// A6（finally 收尾）：两种结构 —— 0.4.19–0.4.22 的 FIN_ANCHOR 带 ensure 的 JSDoc；
//   0.4.32 是 `\t\t}\n\t}\n\tasync ensure(`。二选一，必须恰好命中 1。
const FIN_BODY = `		} finally {
			/* B13 active-run lease v2: release the lease on every exit path, and only
			 * write lastUsedAt back if this shell record is still the owner's current one
			 * (a reclaimed or replaced shell must not be resurrected by a stale reference). */
			if (typeof shell.activeRuns === "number" && shell.activeRuns > 0) shell.activeRuns -= 1;
			if (this.shells.get(owner) === shell) shell.lastUsedAt = this.now();
		}`;
const FIN_OLD_0419 = `	}
	/**
	* Get the owner's live shell, starting one when absent.`;
const FIN_REPL_0419 = FIN_BODY + `
	}
	/**
	* Get the owner's live shell, starting one when absent.`;
const FIN_OLD_0432 = `		}
	}
	async ensure(owner, runtime, cwd, signal) {`;
const FIN_REPL_0432 = `		}
` + FIN_BODY + `
	}
	async ensure(owner, runtime, cwd, signal) {`;

const hits = (a) => src.split(a).length - 1;

// —— 先选形（都在原始 src 上判定，只读）——
let a1, r1;
if (hits(A1t) === 1) { a1 = A1t; r1 = mkR1(A1t); }
else if (hits(A1n) === 1) { a1 = A1n; r1 = mkR1(A1n); }
else {
  console.error('ERROR: anchor "shell-record(A1)" matched ' + hits(A1t) + '/' + hits(A1n) + ' times (expected 1) — aborting, nothing written');
  process.exit(1);
}

let a3, r3;
if (hits(A3_old) === 1) { a3 = A3_old; r3 = R3_old; }
else if (hits(A3_new) === 1) { a3 = A3_new; r3 = R3_new; }
else {
  console.error('ERROR: anchor "sweepIdle insert site (A3)" matched ' + hits(A3_old) + '/' + hits(A3_new) + ' times (expected 1) — aborting, nothing written');
  process.exit(1);
}

let a6, r6;
if (hits(FIN_OLD_0419) === 1) { a6 = FIN_OLD_0419; r6 = FIN_REPL_0419; }
else if (hits(FIN_OLD_0432) === 1) { a6 = FIN_OLD_0432; r6 = FIN_REPL_0432; }
else {
  console.error('ERROR: anchor "run-finally (A6)" matched ' + hits(FIN_OLD_0419) + '/' + hits(FIN_OLD_0432) + ' times (expected 1) — aborting, nothing written');
  process.exit(1);
}

// 应用顺序：a6（run-finally）必须早于 a3（sweepIdle 插入点）。
// 两者在 0.4.32 共享同一段文本（runSerialized 收尾 + async ensure），先插 sweepIdle
// 会把 run-finally 的锚点切碎；先包 finally 再用 a3 插 sweepIdle 则互不干扰。
let applied = 0;
for (const [a, r, name] of [
  [a1, r1, 'shell.lastUsedAt+activeRuns'],
  [a6, r6, 'run-finally'],
  [A2, R2, 'ensure->sweep'],
  [a3, r3, 'sweepIdle(lease-aware)'],
  [A4, R4, 'run-acquire-lease'],
  [A5, R5, 'run-release-refresh'],
]) {
  const n = src.split(a).length - 1;
  if (n !== 1) {
    console.error(`ERROR: anchor "${name}" matched ${n} times (expected 1) — aborting, nothing written`);
    process.exit(1);
  }
  src = src.replace(a, r);
  applied++;
}

if (!src.includes(MARK) || !src.includes(VMARK[0]) || !src.includes(VMARK[1])) {
  console.error('ERROR: sanity failed after edits — nothing written');
  process.exit(1);
}

fs.copyFileSync(TARGET, PRISTINE);
fs.writeFileSync(TARGET, src);
console.log(`APPLIED ${applied} anchors -> ${TARGET}`);
console.log('pristine backup -> ' + PRISTINE);
