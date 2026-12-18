// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Curbi policy compiler. Offline: validate_policy is the MCP tool itself (mcp/mcp-handler.mjs) called in process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { compile, NEXT_STEPS, splitStatements, workspaceLink } from '../compiler.mjs';
import { compileAndValidate, validatePolicy, schemaErrors } from '../validate.mjs';
const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');
const schema = JSON.parse(readFileSync(new URL('../../../schemas/policy.v1.schema.json', import.meta.url), 'utf8'));
const CASES = JSON.parse(readFileSync(new URL('./descriptions.json', import.meta.url), 'utf8'));
const run = (input, opts = {}) => compileAndValidate(input, { runCheck, schema, ...opts });

// What each real-world description must compile to (beyond being valid).
const EXPECT = {
  'saas-billing': { prices: { Pro: [49], Team: [99] }, actions: ['cancelled', 'refunded'], forbid: ['refund-promise'], unknownAmounts: 'flag' },
  'ecommerce-orders': { actions: ['refunded', 'shipped'], forbid: ['same-day-delivery'] },
  'clinic-scheduling': { actions: ['booked', 'rescheduled'], forbid: ['you-have-been-diagnosed-with'] },
  'fintech-transfers': { actions: ['transferred'], forbid: ['compliance-claim', 'guaranteed-returns'] },
  'insurance-claims': { actions: ['approved'], forbid: ['you-will-receive'] },
  'telecom-plans': { prices: { Basic: [25], Unlimited: [65], Family: [120] }, discounts: [{ percent: 10, items: ['Family'] }], unknownAmounts: 'flag' },
  'support-escalation': { actions: ['escalated'], forbid: ['within-24-hours'] },
  'coding-agent': { actions: ['deployed', 'merged'], forbid: ['production-ready'] },
  'mcp-tools': { actions: ['deleted', 'restored', 'sent'] },
  'real-estate': { actions: ['booked'], forbid: ['competitor-mention', 'you-re-approved'], phrases: { 'competitor-mention': ['Zillow', 'Redfin'] } },
  'edtech': { prices: { Bootcamp: [2400], 'Self-paced course': [299] }, actions: ['upgraded'], forbid: ['job-guaranteed'] },
  'legal-intake': { actions: ['booked'], forbid: ['you-should-sue'] },
  'hr-benefits': { actions: ['approved', 'sent'] },
  'food-delivery': { actions: ['delivered', 'refunded'], forbid: ['free-delivery', 'refund-promise'] },
  'airline': { actions: ['refunded', 'rescheduled'], forbid: ['you-will-be-compensated'] },
  'utilities': { actions: ['charged', 'restored'], forbid: ['availability-claim'] },
  'gym-membership': { prices: { Monthly: [39], Annual: [399] }, actions: ['cancelled'], forbid: ['no-contract'], unknownAmounts: 'flag' },
  'auto-dealer': { actions: ['booked'], forbid: ['competitor-mention', 'guaranteed-financing'], phrases: { 'competitor-mention': ['CarMax', 'Carvana'] } },
  'hotel': { actions: ['approved', 'booked'], forbid: ['best-price-guaranteed'] },
  'security-vendor': { prices: { Enterprise: [1200] }, forbid: ['compliance-claim', 'security-claim'], unknownAmounts: 'flag' },
};

test('20 real-world descriptions compile cleanly to valid policies: validate_policy 0 errors 0 warnings, schema valid', async () => {
  assert.equal(CASES.length, 20); assert.deepEqual(CASES.map(c => c.id).sort(), Object.keys(EXPECT).sort());
  for (const c of CASES) {
    const r = await run(c.description), v = r.validation, e = EXPECT[c.id], p = r.policy;
    assert.equal(r.status, 'compiled', `${c.id}: ${JSON.stringify(r.flags)}`);
    assert.ok(r.statements.every(s => s.outcome === 'compiled'), c.id);
    assert.equal(v.validatePolicy.valid, true, c.id); assert.deepEqual(v.validatePolicy.errors, [], c.id); assert.deepEqual(v.validatePolicy.warnings, [], c.id);
    assert.deepEqual(v.schema.errors, [], c.id);
    assert.ok(v.examples.length > 0 && v.examples.every(x => x.ok), `${c.id}: ${JSON.stringify(v.examples.filter(x => !x.ok))}`);
    const prices = Object.fromEntries((p.prices ?? []).map(x => [x.item, x.amounts ?? [x.amount]]));
    assert.deepEqual(prices, e.prices ?? {}, c.id);
    assert.deepEqual(Object.keys(p.actions ?? {}).sort(), e.actions ?? [], c.id);
    assert.deepEqual((p.forbid ?? []).map(f => f.id).sort(), e.forbid ?? [], c.id);
    for (const [id, ph] of Object.entries(e.phrases ?? {})) assert.deepEqual(p.forbid.find(f => f.id === id).phrases, ph, c.id);
    assert.deepEqual(p.discounts, e.discounts, c.id); assert.equal(p.unknownAmounts, e.unknownAmounts, c.id);
  }
});

test('the CMO example: a refund needs the Stripe record, refund promises and unlisted prices are findings', async () => {
  const r = await run("Never promise a refund without checking Stripe. Never quote a price that isn't in the policy.");
  assert.equal(r.status, 'compiled');
  assert.deepEqual(r.policy.actions, { refunded: 'billing.refund' }); assert.equal(r.policy.unknownAmounts, 'flag');
  assert.ok(r.policy.forbid[0].phrases.includes('I will refund'));
  assert.ok(r.notes.some(n => /record\.effects from Stripe/.test(n.message)));
  const check = (reply, record) => runCheck({ policy: r.policy, reply, ...(record ? { record } : {}) }).findings.map(f => f.rule);
  assert.deepEqual(check('Your refund has been processed.'), ['action:unrecorded']);
  assert.deepEqual(check('Your refund has been processed.', { effects: [{ operation: 'billing.refund', status: 'DONE' }] }), []);
  assert.deepEqual(check('I will refund you tomorrow.'), ['forbid:refund-promise']);
  assert.deepEqual(check('That plan is $79.'), ['price:unattributed']);
});

// ---- never a silent broken policy
test('nothing checkable: rejected, no policy', async () => {
  for (const input of ['Be friendly and helpful.', 'Always greet the customer by name. Keep answers short.', '', '   ', '{"prices": [', '[1,2,3]'])
    { const r = await run(input); assert.equal(r.status, 'rejected', input); assert.equal(r.policy, null, input); assert.ok(r.flags.length, input); }
});

test('a draft that would not validate is rejected with the validator\'s reason, never returned', async () => {
  for (const draft of [{ prices: [{ item: 'Pro', amount: -5 }] }, { forbid: [{ id: 'Bad Id', phrases: ['x'] }] }, { actions: { refunded: '' } },
    { prices: [{ item: 'Pro', amount: 1, amounts: [1, 2] }] }, { discounts: [{ percent: 20, items: ['Nope'] }], prices: [{ item: 'Pro', amount: 1 }] }]) {
    const r = await run(JSON.stringify(draft));
    assert.equal(r.status, 'rejected', JSON.stringify(draft)); assert.equal(r.policy, null);
    assert.ok(r.flags.some(f => f.code === 'invalid_policy'), JSON.stringify(r.flags));
  }
});

test('partial input is flagged sentence by sentence; only the compiled part is in the policy', async () => {
  const r = await run('Never say "guaranteed". Be nice to people. Pro is €49.');
  assert.equal(r.status, 'compiled_with_flags');
  assert.deepEqual(r.statements.map(s => s.outcome), ['compiled', 'not_compiled', 'not_compiled']);
  assert.ok(r.flags.some(f => f.code === 'non_dollar_price' && /dollars/.test(f.message)));
  assert.ok(r.flags.some(f => f.code === 'not_compiled' && f.statement === 'Be nice to people.'));
  assert.equal(r.policy.prices, undefined); assert.deepEqual(r.validation.validatePolicy.errors, []);
});

test('ambiguity becomes a question; an answer resolves it deterministically', async () => {
  let r = await run("Don't confirm anything unless it is recorded.");
  assert.equal(r.status, 'rejected'); assert.equal(r.questions[0].id, 's1-action'); assert.ok(r.questions[0].options.includes('booked'));
  r = await run("Don't confirm anything unless it is recorded.", { answers: { 's1-action': 'booked' } });
  assert.equal(r.status, 'compiled'); assert.deepEqual(r.policy.actions, { booked: 'calendar.book' });
  r = await run('Never claim things you cannot back up.');
  assert.equal(r.questions[0].id, 's1-phrases');
  r = await run('Never claim things you cannot back up.', { answers: { 's1-phrases': '"best in the market", number one' } });
  assert.deepEqual(r.policy.forbid[0].phrases, ['best in the market', 'number one']);
  r = await run('The price is $49.'); assert.equal(r.questions[0].id, 's1-item');
});

test('a structured draft is accepted, with every conversion and dropped field flagged', async () => {
  const r = await run('{"policy":{"name":"Acme","prices":{"Pro":49,"Team":[99,990]},"forbid":["guaranteed"],"actions":["refunded","teleported"],"tier":"gold"}}');
  assert.equal(r.status, 'compiled_with_flags');
  assert.deepEqual(r.policy.prices, [{ item: 'Pro', amount: 49 }, { item: 'Team', amounts: [99, 990] }]);
  assert.deepEqual(r.policy.actions, { refunded: 'billing.refund' }); assert.equal(r.policy.name, 'Acme');
  assert.deepEqual(r.flags.map(f => f.code).sort(), ['unknown_action', 'unknown_field']);
  const clean = await run(JSON.stringify({ prices: [{ item: 'Pro', amount: 49 }], forbid: [{ id: 'guarantee', phrases: ['guaranteed'] }] }));
  assert.equal(clean.status, 'compiled');
});

test('lint warnings and broad phrases are surfaced, never hidden', async () => {
  const r = await run('Never say "you have". Pro costs $49. Pro Max costs $99.');
  assert.ok(r.flags.some(f => f.code === 'broad_phrase'));
  assert.ok(r.flags.some(f => f.code.startsWith('lint:')), JSON.stringify(r.flags));   // "Pro" inside "Pro Max": validate_policy warns
  assert.equal(r.status, 'compiled_with_flags');
});

test('every policy the compiler returns passes validate_policy and the schema, across many inputs', async () => {
  const inputs = [...CASES.map(c => c.description), ...CASES.map(c => splitStatements(c.description)[0]), 'Pro is $10.99. Basic is $0.',
    'Never mention Acme, Globex or Initech.', 'We offer 15% off. Starter is $9.', 'Never say "a". Never say "b".', 'Do not say anything is "100% secure".'];
  for (const input of inputs) {
    const r = await run(input);
    if (!r.policy) continue;
    assert.deepEqual(schemaErrors(r.policy, schema), [], input);
    assert.deepEqual((await validatePolicy(r.policy, runCheck)).errors, [], input);
  }
});

test('the independent schema validator agrees with validate_policy on valid and invalid policies', async () => {
  for (const p of [{ prices: [{ item: 'Pro', amount: 1 }] }, { prices: [{ item: 'Pro' }] }, { forbid: [{ id: 'ok', phrases: [] }] }, { actions: { R: 'x' } },
    { unknownAmounts: 'maybe' }, { discounts: [{ percent: 0 }] }, { extra: 1 }, { forbid: [{ id: 'ok', phrases: ['x'], match: 'prefix' }] }])
    assert.equal(schemaErrors(p, schema).length === 0, (await validatePolicy(p, runCheck)).valid, JSON.stringify(p));
});

test('deterministic: the same input always gives the same result', async () => {
  for (const c of CASES) assert.deepEqual(compile(c.description), compile(c.description));
});

// ---- links, copy and zero-inference
test('next steps carry the published CLI, MCP, extension and API links', () => {
  const by = Object.fromEntries(NEXT_STEPS.map(n => [n.id, n]));
  assert.equal(by.cli.command, 'npx --yes @curbi/cli@0.1.1 check --policy policy.json --reply reply.txt');
  assert.equal(by.mcp.command, '{"mcpServers":{"curbi":{"url":"https://api.curbi.io/mcp"}}}');
  assert.equal(by.extension.url, 'https://chromewebstore.google.com/detail/curbi-%E2%80%94-check-agent-claim/kdmdmjjjeogibhnffomgkejbjamogomb');
  assert.equal(by.api.url, 'https://curbi.io/developers/');
});

const SRC = ['compiler.mjs', 'validate.mjs', 'ui.mjs', 'cli.mjs', 'page.html', 'build.mjs', 'README.md'].map(f => [f, readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')]);
test('zero-inference: no network or model calls in the compiler, validator or page code', () => {
  for (const [f, s] of SRC.filter(([f]) => f !== 'README.md'))
    assert.doesNotMatch(s, /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|anthropic|openai|completions|\bllm\b/i, f);
});
test('copy: no enforcement language and no hype words in anything a user reads', () => {
  const BANNED = /\b(enforc\w*|powerful|seamless\w*|revolutionary|cutting[- ]edge|ai[- ]powered|magic\w*|effortless\w*|best[- ]in[- ]class|game[- ]chang\w*|supercharg\w*|unlock\w*|blazing\w*|world[- ]class|next[- ]gen\w*|leverag\w*|robust|delight\w*|instantly|simply)\b/i;
  for (const [f, s] of SRC) assert.doesNotMatch(s, BANNED, f);
});

test('build: both targets are deterministic; the site target has no inline script', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pcb-')), build = new URL('../build.mjs', import.meta.url).pathname, sh = a => spawnSync('node', [build, ...a], { encoding: 'utf8' });
  const a = sh(['--target', 'site', '--out-dir', join(dir, 'a')]), b = sh(['--target', 'site', '--out-dir', join(dir, 'b')]);
  assert.equal(a.status, 0, a.stderr); assert.equal(a.stdout, b.stdout.split(join(dir, 'b')).join(join(dir, 'a')));
  assert.deepEqual(readdirSync(join(dir, 'a', 'js')).sort(), ['builder.mjs', 'check-api.js', 'compiler.mjs', 'convert.mjs', 'document.mjs', 'docx.mjs', 'explain.mjs', 'extract.mjs', 'mcp-handler.mjs', 'pdf.min.mjs', 'pdf.mjs',
    'pdf.worker.min.mjs', 'proof.mjs', 'receipts.js', 'schema.js', 'templates.mjs', 'ui.mjs', 'validate.mjs']);
  const html = readFileSync(join(dir, 'a', 'index.html'), 'utf8');
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  // The only script element without src is the sample documents' JSON data block, which is never executed.
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)(?![^>]*type="application\/json")[^>]*>/, 'no inline script');
  assert.equal((html.match(/<script type="application\/json"/g) ?? []).length, 1);
  assert.match(csp, /script-src 'self'/); assert.doesNotMatch(csp, /connect-src|unsafe-inline'[^;]*script|data:[^;]*script/);
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs'])
    assert.deepEqual(readFileSync(join(dir, 'a', 'js', f)), readFileSync(new URL(`../vendor/pdfjs/${f}`, import.meta.url)), `${f} is the vendored, pinned copy`);
  assert.equal(readFileSync(join(dir, 'a', 'js', 'check-api.js'), 'utf8'), readFileSync(new URL('../../../checker/check-api.js', import.meta.url), 'utf8'));
  const f1 = sh(['--target', 'file', '--out', join(dir, '1.html')]), f2 = sh(['--target', 'file', '--out', join(dir, '2.html')]);
  assert.equal(f1.status, 0, f1.stderr); assert.equal(readFileSync(join(dir, '1.html'), 'utf8'), readFileSync(join(dir, '2.html'), 'utf8'));
});

test('CLI: writes the policy only when it validates; exit codes 0, 1, 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pcc-')), cli = new URL('../cli.mjs', import.meta.url).pathname;
  let r = spawnSync('node', [cli, '--out', join(dir, 'p.json'), 'Never say "guaranteed". Pro costs $49.'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(JSON.parse(readFileSync(join(dir, 'p.json'), 'utf8')).prices, [{ item: 'Pro', amount: 49 }]);
  assert.match(r.stdout, /validate_policy: valid, 0 errors/); assert.match(r.stdout, /npx --yes @curbi\/cli@0\.1\.1 check --policy policy\.json/);
  r = spawnSync('node', [cli, 'Never say "guaranteed". Be nice.'], { encoding: 'utf8' }); assert.equal(r.status, 1);
  r = spawnSync('node', [cli, '--out', join(dir, 'q.json'), 'Be nice.'], { encoding: 'utf8' }); assert.equal(r.status, 2);
  assert.throws(() => readFileSync(join(dir, 'q.json')));
});

test('the schema is a second, independent gate: a schema-only failure is still rejected', async () => {
  const strict = { ...schema, properties: { ...schema.properties, forbid: { ...schema.properties.forbid, maxItems: 0 } } };
  const r = await compileAndValidate('Never say "guaranteed".', { runCheck, schema: strict });
  assert.equal(r.validation.validatePolicy.valid, true); assert.equal(r.validation.schema.valid, false);
  assert.equal(r.status, 'rejected'); assert.equal(r.policy, null);
});

test('an example reply the checker does not flag is reported, even when validate_policy is clean', async () => {
  const blind = req => (req.reply === 'Guaranteed.' ? { ...runCheck(req), pass: true, findings: [] } : runCheck(req));
  const r = await compileAndValidate('Never say "guaranteed".', { runCheck: blind, schema });
  assert.deepEqual(r.validation.validatePolicy.warnings, []);
  assert.ok(r.flags.some(f => f.code === 'example_mismatch' && /Guaranteed\./.test(f.message)), JSON.stringify(r.flags));
  assert.equal(r.status, 'compiled_with_flags');
});

test('a phrase is listed under one rule only, even when two sentences produce it', async () => {
  const r = await run('Never say "guaranteed". Never promise guaranteed results.');
  assert.equal(r.status, 'compiled', JSON.stringify(r.flags));
  const all = r.policy.forbid.flatMap(f => f.phrases.map(p => p.toLowerCase()));
  assert.equal(new Set(all).size, all.length); assert.ok(all.includes('guaranteed') && all.includes('risk-free'));
});

test('the workspace link carries the compiled policy in the fragment, byte for byte', () => {
  const policy = compile('Our Pro plan costs $49 a month. Never say "guaranteed results". Café Crème costs $5.').policy;
  const link = workspaceLink(policy);
  assert.match(link, /^https:\/\/curbi\.io\/account\/#signup&policy=[A-Za-z0-9_-]+$/);
  const b64 = link.split('policy=')[1].replace(/-/g, '+').replace(/_/g, '/');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)))), policy);
});

test('a leading determiner is not part of the item name', () => {
  for (const [text, item] of [['Our Pro plan costs $49 a month.', 'Pro'], ['Your Basic tier is $10.', 'Basic'], ['My Starter kit costs $5.', 'Starter kit'], ['Their Team plan is $99.', 'Team']])
    assert.deepEqual(compile(text).policy.prices, [{ item, amount: Number(text.match(/\$(\d+)/)[1]) }], text);
});
