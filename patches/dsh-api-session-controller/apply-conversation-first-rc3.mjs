#!/usr/bin/env node
/**
 * apply-conversation-first-rc3.mjs — A⑯+A⑰ 会话优先渲染（rc.3 压缩格式适配版）
 *
 * rc.3 的 dsh-api-session-controller/lib/client.js 是**压缩单行**格式（无缩进、模板
 * 字符串用反引号、箭头函数无括号），而 0.2.1-rc.5 是带缩进未压缩版。逻辑语句完全
 * 相同，仅代码风格不同 —— 故本脚本用压缩格式锚点重放同一组语义修改。
 *
 * 用法：
 *   node apply-conversation-first-rc3.mjs            # 重打（幂等）
 *   node apply-conversation-first-rc3.mjs --check    # 只体检
 *   node apply-conversation-first-rc3.mjs --dsh-root <dir>
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const argv = process.argv.slice(2);
const CHECK = argv.includes('--check');
const rootIdx = argv.indexOf('--dsh-root');
const DSH_ROOT = rootIdx >= 0 && argv[rootIdx + 1]
  ? argv[rootIdx + 1]
  : join(homedir(), 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');
const TARGET = join(DSH_ROOT, 'node_modules', '@deepseek-ai', 'dsh-api-session-controller', 'lib', 'client.js');

const EDITS = [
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
    to: 'byId[id]={...previous??{id,displayTitle:id,/*A17d updatedAt*/updatedAt:previous?.updatedAt??Date.now()},',
  },
  {
    id: 'A17c',
    marker: 'A17c re-project',
    from: 'if(this.list.getSnapshot().byId[id]===void 0&&this.manager.subagentAddress(id)!==void 0)this.projectList();',
    to: '/*A17c re-project*/if(this.list.getSnapshot().byId[id]===void 0)this.projectList();',
  },
];

if (!existsSync(TARGET)) { console.error('ERROR: target not found -> ' + TARGET); process.exit(2); }
let src = readFileSync(TARGET, 'utf8');

const results = [];
for (const e of EDITS) {
  const hasMarker = src.includes(e.marker);
  const n = src.split(e.from).length - 1;
  if (hasMarker) { results.push({ id: e.id, state: 'PATCHED' }); continue; }
  if (n === 1) { src = src.replace(e.from, e.to); results.push({ id: e.id, state: 'APPLIED' }); }
  else results.push({ id: e.id, state: n === 0 ? 'MISSING' : 'AMBIGUOUS(' + n + ')' });
}

const bad = results.filter((r) => r.state !== 'PATCHED' && r.state !== 'APPLIED');
for (const r of results) console.log(`  ${r.id.padEnd(6)} ${r.state}`);
if (CHECK) {
  // --check 只读：全部已打 → 退出 0；有缺口 → 退出 1
  const patched = results.filter((r) => r.state === 'PATCHED').length;
  const allPatched = patched === results.length;
  console.log(allPatched
    ? `ALL PATCHED (${patched}/${results.length})`
    : `NOT FULLY PATCHED: ${patched}/${results.length} in place, ${results.length - patched} pending (dry-run: nothing written)`);
  process.exit(allPatched ? 0 : 1);
}
if (bad.length > 0) {
  console.error('\n' + bad.length + ' hunk(s) could not be applied — nothing written.');
  process.exit(2);
}
if (!src.includes('A16 conversation-first')) { console.error('sanity: marker missing'); process.exit(2); }
if (!existsSync(TARGET + '.pristine-cf')) copyFileSync(TARGET, TARGET + '.pristine-cf');
writeFileSync(TARGET, src);
console.log('\nWRITTEN ' + TARGET);
console.log('pristine -> ' + TARGET + '.pristine-cf');
