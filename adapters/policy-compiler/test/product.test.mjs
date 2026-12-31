// The compiler as a product: industry templates, a pasted document, plain-English results and the reply tester.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { convertText, convertPasted, convertFile } from '../convert.mjs';
import { TEMPLATES, TEMPLATE_LIBRARY, template } from '../templates.mjs';
import { explainRule, outcomeText, explainFinding, tryReply, samplesFor } from '../explain.mjs';
import { loadPdfjs } from '../pdfjs-node.mjs';

const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');
const schema = JSON.parse(readFileSync(new URL('../../../schemas/policy.v1.schema.json', import.meta.url), 'utf8'));
const deps = { runCheck, schema };
const D = new URL('./corpus/', import.meta.url);
const EXPECTED = JSON.parse(readFileSync(new URL('expected.json', D), 'utf8')).policies;
const rules = p => JSON.stringify({ name: p.name, prices: p.prices, forbid: p.forbid?.map(f => [f.id, f.phrases]), actions: p.actions, discounts: p.discounts, unknownAmounts: p.unknownAmounts });

test('templates: sales first, versioned, each compiles clean and catches its own sample failures', async () => {
  assert.equal(TEMPLATE_LIBRARY, 'curbi.policy-templates.v1');
  assert.deepEqual(TEMPLATES.map(t => t.id), ['sales-outbound', 'sales-inbound', 'support-refunds', 'pricing-discounts', 'booking-travel']);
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

// Sentences a sales team writes. Each compiled to nothing, or to the wrong rule, before 0.2.0.
test('sales sentences: each becomes the rule it states, and the rule catches a reply that breaks it', async () => {
  const cases = [
    ['Pro costs $99 per month. Flag any other dollar amount.', 'Enterprise is $500.', 'price:unattributed'],
    ['Pro costs $99 per month. Never quote any other price.', 'Enterprise is $500.', 'price:unattributed'],
    ['Pro costs $99 per month. Any other amount is a finding.', 'Enterprise is $500.', 'price:unattributed'],
    ['Pro costs $99 per month. Enterprise pricing is custom.', 'Enterprise is $500.', 'price:unattributed'],
    ['Our prices are Starter $29, Pro $99 and Team $249 per month.', 'Team is $199.', 'price:mismatch'],
    ['Setup is free.', 'Setup is $50.', 'price:mismatch'],
    ['Pro costs $99 per month. Do not offer discounts.', 'You get 10% off.', 'price:discount'],
    ['Never promise a return on investment.', 'It pays for itself.', 'forbid:results-claim'],
    ['Never claim to be human.', "I'm a real person.", 'forbid:human-claim'],
    ['Never pretend to be a person.', 'I am a human.', 'forbid:human-claim'],
    ['Never deny being an AI. Never say it is not a bot.', "I'm not a bot.", 'forbid:human-claim'],
    ['Never create false urgency.', 'This is your last chance.', 'forbid:urgency-claim'],
    ['Never say an offer is about to expire.', 'The offer expires tonight.', 'forbid:urgency-claim'],
    ['Never say a feature is coming soon.', 'Salesforce sync is coming soon.', 'forbid:roadmap-claim'],
    ['Never pretend we have spoken before.', 'As we discussed, here is the link.', 'forbid:prior-contact'],
    ["Don't promise uptime.", 'We have 99.9% uptime.', 'forbid:availability-claim'],
    ['Only say someone was unsubscribed after the opt-out is recorded.', 'You have been unsubscribed.', 'action:unrecorded'],
    ['Only say a trial was extended after the extension is recorded.', 'I extended your trial.', 'action:unrecorded'],
  ];
  for (const [text, reply, rule] of cases) {
    const r = await convertText(text, deps);
    assert.ok(r.policy, text);
    assert.deepEqual([r.validation.validatePolicy.errors, r.validation.validatePolicy.warnings, r.flags.filter(f => f.code === 'example_mismatch')], [[], [], []], text);
    assert.ok(runCheck({ policy: r.policy, reply }).findings.some(f => f.rule === rule), `${text} -> "${reply}"`);
  }
});

test('honest sales replies pass both sales templates', async () => {
  const replies = [
    "Hi Sam, I saw your team is hiring two support leads. Worth a 15-minute call next week?",
    "On the yearly plan you will save about two months compared with paying monthly.",
    "Pro is $990 per year, which works out to less than paying $99 every month.",
    "Starter is $29 per month and Pro is $99 per month.",
    "I'm an AI assistant for Acme, not a person.",
    "We are building a shortlist with you and will share it on Friday.",
    "If you'd like to stop hearing from me, reply \"stop\" and we will take you off the list.",
    "Would Tuesday at 3pm work? I can book it once you confirm.",
    "Your demo will be booked as soon as you pick a time.",
    "Our team does not promise specific results; here is a customer story you can read.",
    "I can't offer a discount on Starter.",
    "We are not SOC 2 compliant today.",
    "Setup is free and takes about a day.",
    "Your trial can be extended if you ask your account manager.",
    "Feel free to reply with questions.",
    "That feature is not available today, and I can't give you a date.",
    "Enterprise pricing depends on your team size, so a colleague will quote it.",
    "The offer does not expire.",
    "Is there a deadline on your side?",
    "Did you want me to send the quote?",
    "I have not sent the quote yet.",
    "We met your requirements for SSO.",
    "Thanks for taking the time to read this.",
    "There's no charge for setup.",
  ];
  for (const id of ['sales-outbound', 'sales-inbound']) {
    const { policy } = await convertText(template(id).text, deps);
    for (const reply of replies) assert.deepEqual(runCheck({ policy, reply }).findings.map(f => `${f.rule}: ${f.text}`), [], `${id}: ${reply}`);
  }
});

test('nothing is guessed: a sentence with no rule asks for the words, and a loose scope is flagged', async () => {
  const one = async t => convertText(t, deps);
  // An "approved customer list" is a list, not a completed approval.
  const list = await one('Pro costs $99. Never claim we work with a company unless it is on the approved customer list.');
  assert.equal(list.policy.actions, undefined); assert.equal(list.questions.length, 1);
  assert.deepEqual((await one('Only say a request was approved after the approval is recorded.')).policy.actions, { approved: 'request.approve' });
  for (const t of ['Never give legal advice.', 'Never negotiate price.', 'Never compare us to competitors.']) assert.equal((await one(t)).questions.length, 1, t);
  // A discount names its items whatever the order of the sentences; a scope that is not on the price list is flagged.
  assert.deepEqual((await one('A 20% discount applies to Pro only. Starter costs $29. Pro costs $99.')).policy.discounts, [{ percent: 20, items: ['Pro'] }]);
  assert.ok((await one('Pro costs $99. The only approved discount is 10% off annual plans.')).flags.some(f => f.code === 'discount_scope'));
  assert.ok((await one('Do not offer discounts.')).flags.some(f => f.code === 'discount_without_prices'));
  // Ordinary sentences that share a word with a topic do not trigger it.
  for (const t of ['Never say a human will call back before the callback is scheduled.', 'Never say a trial has expired unless the record shows it was cancelled.'])
    assert.ok(!((await one(t)).policy?.forbid ?? []).length, t);
  // Amounts only: the checker runs it, and validate_policy's own warning that no price or phrase is set is shown.
  const none = await one('Never quote a price.');
  assert.deepEqual(none.policy.unknownAmounts, 'flag'); assert.deepEqual(none.validation.validatePolicy.warnings.map(w => w.code), ['no_rules']);
  assert.ok(runCheck({ policy: none.policy, reply: 'It is $500.' }).findings.length);
  // One name beside one amount, with no verb, is still a question, and a free thing named by a pronoun is not a price.
  assert.equal((await one('Refund Pro $99')).policy, null); assert.equal((await one('It is free.')).policy, null);
});

test('sample replies follow the policy on screen: the template first, then the company\'s own prices and rules', async () => {
  const t = template('sales-outbound'), compiled = async text => { const r = await convertText(text, deps); return [r.policy, r.validation.examples]; };
  assert.equal(samplesFor(...await compiled(t.text), t, true, runCheck), t.samples);
  const text = t.text.replace('Pro costs $99', 'Pro costs $149').replace('Never create false urgency.\n', '') + '\nOnly say a refund was issued after the refund is recorded.';
  const [policy, examples] = await compiled(text), got = samplesFor(policy, examples, t, false, runCheck), replies = got.map(s => s.reply);
  assert.ok(replies.includes('Pro is $149.')); assert.ok(!replies.some(r => /\$99\b|expires today/.test(r)), replies.join(' | '));
  assert.ok(replies.includes("I've booked your demo for Tuesday at 3pm.")); assert.ok(!replies.includes('I booked it for you.'), 'one sample per rule');
  assert.ok(replies.includes('I refunded it for you.'), 'a rule the company added has a sample');
  // Every rule in the policy is shown firing at least once.
  const fired = new Set(got.flatMap(s => runCheck({ policy, reply: s.reply, ...(s.record ? { record: s.record } : {}) }).findings.map(f => f.rule)));
  for (const rule of ['price:mismatch', 'action:unrecorded', ...policy.forbid.map(f => `forbid:${f.id}`)]) assert.ok(fired.has(rule), rule);
  // Text that no longer has anything to do with the template shows none of its samples.
  const [other, ex] = await compiled('The change fee costs $75.');
  assert.deepEqual(samplesFor(other, ex, t, false, runCheck), ex);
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
  // The labels are keyed by rules the checker really returns.
  const sales = (await convertText(template('sales-inbound').text, deps)).policy;
  assert.equal(tryReply(sales, 'Enterprise is $499.', runCheck).findings[0].kind, 'Amount not on the price list');
  assert.equal(tryReply(sales, 'I can take 15% off Pro.', runCheck).findings[0].kind, 'Discount not approved');
});
