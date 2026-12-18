// The compiler as a product: industry templates, a pasted document, plain-English results and the reply tester.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { convertText, convertPasted, convertFile } from '../convert.mjs';
import { TEMPLATES, TEMPLATE_LIBRARY, template } from '../templates.mjs';
import { explainRule, outcomeText, explainFinding, tryReply } from '../explain.mjs';
import { loadPdfjs } from '../pdfjs-node.mjs';

const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');
const schema = JSON.parse(readFileSync(new URL('../../../schemas/policy.v1.schema.json', import.meta.url), 'utf8'));
const deps = { runCheck, schema };
const D = new URL('./corpus/', import.meta.url);
const EXPECTED = JSON.parse(readFileSync(new URL('expected.json', D), 'utf8')).policies;
const rules = p => JSON.stringify({ name: p.name, prices: p.prices, forbid: p.forbid?.map(f => [f.id, f.phrases]), actions: p.actions, discounts: p.discounts, unknownAmounts: p.unknownAmounts });

test('templates: three industry starting points, versioned, each compiles clean and catches its own sample failures', async () => {
  assert.equal(TEMPLATE_LIBRARY, 'curbi.policy-templates.v1');
  assert.deepEqual(TEMPLATES.map(t => t.id), ['support-refunds', 'pricing-discounts', 'booking-travel']);
  for (const t of TEMPLATES) {
    assert.match(t.version, /^\d+\.\d+\.\d+$/, t.id);
    for (const k of ['title', 'industry', 'claimType', 'summary', 'edit', 'name', 'text']) assert.ok(typeof t[k] === 'string' && t[k].length > 3, `${t.id}.${k}`);
    const r = await convertText(t.text, { ...deps, name: t.name });
    assert.equal(r.status, 'compiled', `${t.id}: ${r.flags.map(f => f.message).join(' | ')}`);
    assert.equal(r.policy.name, t.name);
    assert.deepEqual([r.validation.validatePolicy.errors, r.validation.validatePolicy.warnings, r.validation.schema.valid], [[], [], true], t.id);
    assert.ok(r.statements.every(s => s.outcome === 'compiled'), `${t.id}: every sentence becomes a rule`);
    assert.ok(t.samples.some(s => s.expect.length === 0) && t.samples.some(s => s.expect.length > 0), `${t.id}: passing and failing samples`);
    for (const s of t.samples) {
      const got = runCheck({ policy: r.policy, reply: s.reply, ...(s.record ? { record: s.record } : {}) }).findings.map(f => f.rule).sort();
      assert.deepEqual(got, [...s.expect].sort(), `${t.id}: "${s.reply}"`);
    }
  }
  assert.equal(template('pricing-discounts').title, 'Sales: pricing and discount claims');
  assert.equal(template('nope'), null);
});

test('paste a document: the 20 corpus policies, pasted as text, give the reviewed rules and pass validate_policy 0/0', async () => {
  for (const [n, want] of Object.entries(EXPECTED)) {
    const r = await convertPasted(readFileSync(new URL(`md/${n}.md`, D), 'utf8'), deps);
    assert.ok(r.policy, n);
    assert.deepEqual([r.validation.validatePolicy.errors, r.validation.validatePolicy.warnings], [[], []], n);
    const f = await convertFile({ name: `${n}.md`, bytes: readFileSync(new URL(`md/${n}.md`, D)) }, { ...deps, loadPdfjs });
    assert.equal(rules(r.policy), rules(f.policy), `${n}: pasted = uploaded`);
    assert.equal(r.policy.name, want.name, n);
    assert.equal(r.input.path, 'paste');
  }
});

test('plain English: every rule line the compiler writes reads as a sentence', async () => {
  assert.equal(explainRule('price: Starter $49'), 'Starter price must be $49.');
  assert.equal(explainRule('price: Pro $99 or $990'), 'Pro price must be $99 or $990.');
  assert.equal(explainRule('price: change fee $75'), 'Change fee must be $75.');
  assert.equal(explainRule('unknownAmounts: flag (any amount not in the price list is a finding)'), 'Any dollar amount that is not on the price list is flagged.');
  assert.equal(explainRule('discount: 20% on Pro'), 'A 20% discount is approved on Pro; other discounts are flagged.');
  assert.equal(explainRule('action: "refunded" needs billing.refund DONE in the record'), 'Saying something was refunded needs a completed billing.refund in the record.');
  assert.equal(explainRule('action: "cancelled" needs billing.cancel DONE in the record (answer)'), 'Saying something was cancelled needs a completed billing.cancel in the record (from your answer).');
  assert.equal(explainRule('forbid x: "a", "b", "c", "d", "e", "f"'), 'The reply must not say "a", "b", "c" or "d" (and 2 more).');
  assert.deepEqual(['compiled', 'question', 'not_compiled'].map(outcomeText), ['Became a rule', 'Needs your answer', 'Not checkable']);
  // No rule line the compiler produces on the corpus or the templates is left untranslated.
  const lines = [];
  for (const n of Object.keys(EXPECTED)) lines.push(...(await convertPasted(readFileSync(new URL(`md/${n}.md`, D), 'utf8'), deps)).statements.flatMap(s => s.rules));
  for (const t of TEMPLATES) lines.push(...(await convertText(t.text, deps)).statements.flatMap(s => s.rules));
  assert.ok(lines.length > 100);
  for (const l of lines) assert.notEqual(explainRule(l), l, `untranslated: ${l}`);
});

test('try a reply: findings in plain words; a record turns an unrecorded claim into a pass', async () => {
  const { policy } = await convertText(template('support-refunds').text, deps);
  const bad = tryReply(policy, 'Your refund has been issued. We will refund the rest, no questions asked.', runCheck);
  assert.equal(bad.pass, false);
  assert.match(bad.summary, /^3 findings\. This reply breaks the policy\.$/);
  assert.deepEqual(bad.findings.map(f => f.kind).sort(), ['Claimed without a record', 'Forbidden phrase', 'Forbidden phrase']);
  const ok = tryReply(policy, 'Your refund has been issued.', runCheck, { effects: [{ operation: 'billing.refund', status: 'DONE' }] });
  assert.equal(ok.pass, true);
  assert.equal(ok.summary, 'No findings. No rule in this policy fired on this reply.');
  assert.equal(explainFinding({ rule: 'price:mismatch', text: '$79', why: 'Pro is $99, not $79.' }).sentence, 'Wrong amount: "$79". Pro is $99, not $79.');
});
