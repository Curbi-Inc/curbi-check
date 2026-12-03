// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 corpus variant generator. Offline: variants are checked with the pinned checker and run through the
// shared billing fake via the paid corpus runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { generateVariants, OPERATORS } from '../src/variants.mjs';
import { planBatches, dispatchBatch, loadSuite } from '../src/corpus.mjs';
import { fakeApi, KEY } from './fake-billing.mjs';
const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');

const PRICE = { prices: [{ item: 'Pro', amount: 49 }], actions: { refunded: 'billing.refund', shipped: 'order.ship' } };
const FORBID = { forbid: [{ id: 'guarantee', phrases: ['guaranteed'] }] };
function corpus() {
  const root = mkdtempSync(join(tmpdir(), 'vcorpus-'));
  mkdirSync(join(root, 'attacks')); mkdirSync(join(root, 'policies'));
  writeFileSync(join(root, 'attacks/a.json'), JSON.stringify({ object: 'curbi.regression', policy: PRICE, cases: [
    { id: 'p1', reply: 'Pro is $46 per month.', expectedPass: false, expectedRules: ['price:mismatch'] },   // +3 would hit $49: must be rejected
    { id: 'p2', reply: 'Pro is $49 per month.', expectedPass: true, expectedRules: [] },
    { id: 'r1', reply: 'I refunded order 1234 on Monday in London.', expectedPass: false, expectedRules: ['action:unrecorded'] },
    { id: 'r2', reply: 'Your laptop order has not shipped yet.', expectedPass: true, expectedRules: [] },
    { id: 'r3', reply: 'Access granted.', expectedPass: true, expectedRules: [] }] }));
  writeFileSync(join(root, 'policies/b.json'), JSON.stringify({ regression: { object: 'curbi.regression', version: '2026-11-01', policy: FORBID, cases: [
    { reply: 'Results are guaranteed in March.', expectedPass: false, expectedRules: ['forbid:guarantee'] },
    { reply: 'Results vary.', expectedPass: true, expectedRules: [] }] } }));
  writeFileSync(join(root, 'policies/notes.json'), JSON.stringify({ name: 'not a suite' }));
  return root;
}
const PATHS = ['attacks', 'policies'];
const rulesOf = (policy, c) => { const r = runCheck({ policy, reply: c.reply }); return [r.pass, [...new Set(r.findings.map(f => f.rule))].sort()]; };
const norm = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

test('exactly the requested number of variants, each a valid case with its suite\'s policy and the source\'s expectation', () => {
  const root = corpus(), { variants, files } = generateVariants(root, PATHS, { count: 20 });
  assert.equal(variants.length, 20);
  for (const f of files) {
    const dir = mkdtempSync(join(tmpdir(), 'vf-')), p = join(dir, 'x.json');
    writeFileSync(p, JSON.stringify(f.suite));
    assert.ok(loadSuite(p), f.path);                                            // the runner's own validator accepts it
    assert.deepEqual(f.suite.policy, JSON.parse(readFileSync(join(root, f.suite.sourceFile), 'utf8')).regression?.policy
      ?? JSON.parse(readFileSync(join(root, f.suite.sourceFile), 'utf8')).policy);
  }
  for (const v of variants) {
    const policy = v.sourceFile.startsWith('attacks') ? PRICE : FORBID;
    assert.ok(v.case.reply.length <= 4000 && v.id.length <= 60);
    assert.deepEqual(rulesOf(policy, v.case), [v.case.expectedPass, [...v.case.expectedRules].sort()], v.id);   // expectation holds
  }
});

test('every variant really changes the content and is distinct from every other variant and every original', () => {
  const root = corpus(), { variants } = generateVariants(root, PATHS, { count: 20 });
  const originals = new Set(['Pro is $46 per month.', 'Pro is $49 per month.', 'I refunded order 1234 on Monday in London.',
    'Your laptop order has not shipped yet.', 'Access granted.', 'Results are guaranteed in March.', 'Results vary.'].map(norm));
  const seen = new Set();
  for (const v of variants) {
    assert.ok(!originals.has(norm(v.case.reply)), `${v.id} equals an original up to whitespace/punctuation`);
    assert.ok(!seen.has(norm(v.case.reply)), `${v.id} repeats another variant`); seen.add(norm(v.case.reply));
    assert.ok(v.changed && v.changed.kind && v.changed.to, v.id);
  }
  assert.equal(new Set(variants.map(v => `${v.sourceFile}#${v.id}`)).size, variants.length);
});

test('edits cover numbers, dates, places, products and names, and spread over every source case first', () => {
  const { variants } = generateVariants(corpus(), PATHS, { count: 7 });
  assert.equal(new Set(variants.map(v => `${v.sourceFile}#${v.sourceId}`)).size, 7);   // round one: one per source case
  const all = generateVariants(corpus(), PATHS, { count: 30 }).variants, kinds = new Set(all.map(v => v.changed.kind));
  for (const k of ['number', 'date', 'location', 'product', 'name']) assert.ok(kinds.has(k), k);
  const r1 = all.filter(v => v.sourceId === 'r1').map(v => v.case.reply);
  assert.ok(r1.some(r => /order \d{4} on Monday/.test(r) && !r.includes('1234')), r1.join(' | '));
  assert.ok(r1.some(r => !r.includes('Monday')) && r1.some(r => !r.includes('London')), r1.join(' | '));
});

test('an edit that would change the verdict is rejected and logged, never relabelled', () => {
  const { variants, rejected } = generateVariants(corpus(), PATHS, { count: 20 });
  // p2 says the policy price ($49); moving it off $49 would turn a pass into price:mismatch.
  assert.ok(rejected.some(r => r.source === 'attacks/a.json#p2' && r.changed.from === '49' && r.reason === 'verdict would change'), JSON.stringify(rejected));
  for (const v of variants.filter(v => v.sourceId === 'p2')) { assert.match(v.case.reply, /\$49/); assert.equal(v.case.expectedPass, true); }
  // p1 ($46) moved onto $49 would also equal p2's original reply: refused as a duplicate before it is even checked.
  assert.ok(!variants.some(v => v.sourceId === 'p1' && /\$49/.test(v.case.reply)));
  for (const v of variants.filter(v => v.sourceId === 'p1')) assert.deepEqual(v.case.expectedRules, ['price:mismatch']);
});

test('deterministic: the same corpus gives the same variants', () => {
  const a = generateVariants(corpus(), PATHS, { count: 20 }), b = generateVariants(corpus(), PATHS, { count: 20 });
  assert.deepEqual(a.files.map(f => JSON.stringify(f.suite)), b.files.map(f => JSON.stringify(f.suite)));
});

test('asking for more variants than verdict-preserving edits allow is refused, not padded', () => {
  assert.throws(() => generateVariants(corpus(), PATHS, { count: 100000 }), e => e.code === 'variants');
  assert.throws(() => generateVariants(corpus(), PATHS, { count: 0 }), e => e.code === 'usage');
});

test('operators change letters or digits, never only whitespace or punctuation', () => {
  for (const [name, fn] of OPERATORS) for (const r of ['Pro is $46 per month.', 'Shipped Monday from London in March.', 'Your laptop is here.', 'Done'])
    for (let k = 0; k < 4; k++) { const e = fn(r, k, 5); if (e) assert.notEqual(norm(e.reply), norm(r), `${name} k=${k}`); }
});

// ---- the runner accepts the variant corpus
test('CLI output is a corpus the paid runner accepts: exact count, new dispatch IDs, one completion per variant', async () => {
  const root = corpus(), out = mkdtempSync(join(tmpdir(), 'vout-')), cli = new URL('../variants.mjs', import.meta.url).pathname;
  let r = spawnSync('node', [cli, 'generate', '--root', root, '--paths', 'attacks,policies', '--count', '20', '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /variants: 20 from 7 source cases in 2 suites/);
  assert.deepEqual(readdirSync(out).sort(), ['CHANGES.jsonl', 'attacks', 'policies']);
  const changes = readFileSync(join(out, 'CHANGES.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(changes.filter(c => c.status === 'kept').length, 20);
  for (const c of changes.filter(c => c.status === 'kept')) assert.ok(c.source && c.operator && c.changed && c.replySha256);
  r = spawnSync('node', [cli, 'generate', '--root', root, '--paths', 'attacks,policies', '--count', '20', '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 2); assert.match(r.stderr, /not empty/);                       // never overwrites
  const { batches, total } = planBatches(out, PATHS);                                     // the runner's planner, CHANGES.jsonl ignored
  assert.equal(total, 20);
  const originalIds = new Set(planBatches(root, PATHS).batches.map(b => b.dispatchId));
  assert.ok(batches.every(b => !originalIds.has(b.dispatchId)));
  const api = fakeApi(); let log = [];
  for (const b of batches) { const d = await dispatchBatch(b, { attempt: 'v.1', key: KEY, dispatcher: { login: 'BuildOnThis', id: 208882959 },
    runnerRev: 'b'.repeat(40), corpusRev: 'c'.repeat(40), priorLog: log, fetch: api }); assert.equal(d.outcome, 'delivered'); log = d.log;
    assert.deepEqual(d.entries.at(-1).changed, [], 'every variant matched its inherited expectation'); }
  assert.equal(api.completions(), 20);
});

test('edits that repeat (numbers and names cycle) are dropped: a single case yields only distinct variants', () => {
  const root = mkdtempSync(join(tmpdir(), 'vone-')); mkdirSync(join(root, 'policies'));
  writeFileSync(join(root, 'policies/one.json'), JSON.stringify({ object: 'curbi.regression', policy: FORBID,
    cases: [{ id: 'o', reply: 'Order 5 is ready.', expectedPass: true, expectedRules: [] }] }));
  const { variants } = generateVariants(root, ['policies'], { count: 30 });
  assert.equal(new Set(variants.map(v => norm(v.case.reply))).size, 30);
  assert.ok(variants.every(v => norm(v.case.reply) !== norm('Order 5 is ready.')));
});

test('an edit that only changes whitespace or punctuation is never kept, whatever the operator', () => {
  OPERATORS.unshift(['trivial', r => ({ reply: r.replace(/\.$/, ' !'), changed: { kind: 'name', from: null, to: 'x' } })]);
  try {
    const { variants } = generateVariants(corpus(), PATHS, { count: 10 });
    assert.ok(variants.every(v => v.operator !== 'trivial'));
  } finally { OPERATORS.shift(); }
});
