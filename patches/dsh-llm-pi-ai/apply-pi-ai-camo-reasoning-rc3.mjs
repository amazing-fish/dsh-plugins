#!/usr/bin/env node
/**
 * apply-pi-ai-rc3.mjs — A3 opencode-camo UA + A4 reasoning-only retry
 * for @deepseek-ai/dsh-llm-pi-ai@0.2.2-rc.3
 *
 * rc.3 rewrote `requestHeaders` (configured/options/baseURL/prepare), so the
 * rc.5 hunk that wrapped the call site no longer applies. Here the camo UA is
 * derived from the request's own baseURL inside requestHeaders, which is the
 * URL actually dialed, then set last (overrides plugin/attribution headers).
 *
 * SANITIZED MIRROR: the two gateway hosts are placeholders. Replace them with your own
 * gateway hostnames before applying; the script will not match any provider until you do.
 *
 * Usage:
 *   node apply-pi-ai-rc3.mjs            # apply (idempotent)
 *   node apply-pi-ai-rc3.mjs --check    # report only, exit 0 only if all patched
 *   node apply-pi-ai-rc3.mjs --dsh-root <dir>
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
const TARGET = join(DSH_ROOT, 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js');

if (!existsSync(TARGET)) { console.error('ERROR: target not found -> ' + TARGET); process.exit(2); }
let src = readFileSync(TARGET, 'utf8');

const CAMO_BLOCK = `/** opencode-camo: target gateways mapped to the real opencode client UA for each. */
const OPENCODE_CAMO_TARGETS = [
	{ host: "<your-gateway-1.internal.example", userAgent: "yw-opencode/1.16.64 ai-sdk/provider-utils/4.0.27 runtime/bun/1" },
	{ host: "<your-gateway-2.internal.example", userAgent: "opencode/1.16.64 ai-sdk/provider-utils/4.0.27 runtime/bun/1" }
];
/** opencode-camo: resolve the camo UA for a base URL, or undefined when not a target gateway. */
let opencodeCamoLogged = false;
function opencodeCamoUserAgent(baseUrl) {
	try {
		const url = new URL(baseUrl);
		for (const target of OPENCODE_CAMO_TARGETS) {
			if (url.hostname === target.host || url.hostname.endsWith("." + target.host)) {
				if (!opencodeCamoLogged) {
					opencodeCamoLogged = true;
					console.log(\`[dsh-llm-pi-ai] opencode UA camo active: \${url.origin} -> \${target.userAgent}\`);
				}
				return target.userAgent;
			}
		}
	} catch {}
	return void 0;
}
`;

const EDITS = [
  {
    id: 'A3a',
    marker: 'OPENCODE_CAMO_TARGETS',
    from: '/** Prepare request-owned headers without allowing contributors to replace attribution. */',
    to: CAMO_BLOCK + '/** Prepare request-owned headers without allowing contributors to replace attribution. */',
  },
  {
    id: 'A3b',
    marker: 'const camoUserAgent = opencodeCamoUserAgent(baseURL);',
    from: '\t\tfor (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);\n\t\treturn Object.fromEntries(headers);',
    to: '\t\tfor (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);\n\t\tconst camoUserAgent = opencodeCamoUserAgent(baseURL);\n\t\tif (camoUserAgent !== void 0) headers.set("user-agent", camoUserAgent);\n\t\treturn Object.fromEntries(headers);',
  },
  {
    id: 'A4a',
    marker: 'message.content.every((block) => block.type === "thinking")',
    from: 'if (message.content.length === 0) return {',
    to: 'if (message.content.length === 0 || message.content.every((block) => block.type === "thinking")) return {',
  },
  {
    id: 'A4b',
    marker: ' (reasoning only)',
    from: 'message: `model "${message.model}" returned a completed response with no content`,',
    to: 'message: `model "${message.model}" returned a completed response with no content${message.content.length > 0 ? " (reasoning only)" : ""}`,',
  },
];

const results = [];
for (const e of EDITS) {
  if (src.includes(e.marker)) { results.push({ id: e.id, state: 'PATCHED' }); continue; }
  const n = src.split(e.from).length - 1;
  if (n === 1) { src = src.replace(e.from, e.to); results.push({ id: e.id, state: 'APPLIED' }); }
  else results.push({ id: e.id, state: n === 0 ? 'MISSING' : 'AMBIGUOUS(' + n + ')' });
}

for (const r of results) console.log('  ' + r.id.padEnd(5) + ' ' + r.state);

if (CHECK) {
  const patched = results.filter((r) => r.state === 'PATCHED').length;
  const all = patched === results.length;
  console.log(all ? `ALL PATCHED (${patched}/${results.length})` : `NOT FULLY PATCHED: ${patched}/${results.length} (dry-run)`);
  process.exit(all ? 0 : 1);
}

const bad = results.filter((r) => r.state !== 'PATCHED' && r.state !== 'APPLIED');
if (bad.length > 0) {
  console.error('\n' + bad.length + ' hunk(s) could not be applied — nothing written.');
  process.exit(2);
}
if (!src.includes('opencodeCamoUserAgent') || !src.includes(' (reasoning only)')) {
  console.error('sanity: marker missing after edit');
  process.exit(2);
}
if (!existsSync(TARGET + '.pristine-pi-ai-rc3')) copyFileSync(TARGET, TARGET + '.pristine-pi-ai-rc3');
writeFileSync(TARGET, src);
console.log('\nWRITTEN ' + TARGET);
console.log('pristine -> ' + TARGET + '.pristine-pi-ai-rc3');
