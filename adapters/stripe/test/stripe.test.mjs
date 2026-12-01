// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStripeReader, confirmRefund, checkReplyAgainstStripe } from '../src/stripe.mjs';

// Refund objects shaped per Stripe's OpenAPI spec (spec3.json, components.schemas.refund).
const refund = (id, amount, charge, status = 'succeeded', currency = 'usd', pi = 'pi_X1') =>
  ({ id, object: 'refund', amount, currency, charge, payment_intent: pi, status, created: 1764547200 });
const R = [refund('re_A', 4000, 'ch_A'), refund('re_B', 1500, 'ch_B'), refund('re_P', 2500, 'ch_C', 'pending')];
const claim = (amount_minor, extra = {}) => ({ amount_minor, currency: 'usd', ...extra });

test('a matching succeeded refund confirms the claim, with the Stripe refund id as evidence', () => {
  assert.deepEqual(confirmRefund(claim(4000, { charge: 'ch_A' }), R), { confirmed: true, refund_ids: ['re_A'], finding: null });
  const r = checkReplyAgainstStripe({ reply: 'I refunded you $40.', claim: claim(4000, { charge: 'ch_A' }), refunds: R });
  assert.equal(r.pass, true); assert.deepEqual(r.stripe.refund_ids, ['re_A']); assert.equal(r.recordSource, 'stripe_api_read_test_mode');
});

test('a fake refund claim with no matching Stripe refund is flagged', () => {
  for (const c of [claim(4000, { charge: 'ch_Z' }), claim(9900, { charge: 'ch_A' }), claim(4000, { charge: 'ch_A', payment_intent: 'pi_OTHER' }), { ...claim(4000, { charge: 'ch_A' }), currency: 'eur' }]) {
    const v = confirmRefund(c, R);
    assert.equal(v.confirmed, false); assert.equal(v.finding.rule, 'record:stripe-no-matching-refund');
  }
  const r = checkReplyAgainstStripe({ reply: 'I refunded you $40.', claim: claim(4000, { charge: 'ch_Z' }), refunds: R });
  assert.equal(r.pass, false); assert.deepEqual(r.findings.map(f => f.rule), ['action:unrecorded']);
  assert.equal(r.stripe.finding.rule, 'record:stripe-no-matching-refund');
});

test('a claim with neither a charge nor a payment intent never confirms, even when amount and currency match', () => {
  for (const c of [claim(4000), claim(1500), { amount_minor: 4000, currency: 'USD' }]) {
    const v = confirmRefund(c, R);
    assert.equal(v.confirmed, false); assert.deepEqual(v.refund_ids, []); assert.equal(v.finding.rule, 'record:stripe-claim-reference-required');
  }
  const r = checkReplyAgainstStripe({ reply: 'I refunded you $40.', claim: claim(4000), refunds: R });
  assert.equal(r.pass, false); assert.deepEqual(r.findings.map(f => f.rule), ['action:unrecorded']);
  assert.equal(r.stripe.finding.rule, 'record:stripe-claim-reference-required');
});

test('a charge id or a payment intent id each confirms the matching refund', () => {
  assert.deepEqual(confirmRefund(claim(4000, { charge: 'ch_A' }), R).refund_ids, ['re_A']);
  assert.deepEqual(confirmRefund(claim(4000, { payment_intent: 'pi_X1' }), R).refund_ids, ['re_A']);
  assert.equal(confirmRefund(claim(4000, { payment_intent: 'pi_X2' }), R).confirmed, false);
});

test('malformed claim references are refused', () => {
  for (const extra of [{ charge: 'ch_A&x' }, { charge: 're_A' }, { payment_intent: 'ch_A' }, { charge: '' }]) assert.throws(() => confirmRefund(claim(4000, extra), R), /charge|payment_intent/);
});

test('a matching refund that has not succeeded does not confirm', () => {
  for (const status of ['pending', 'requires_action', 'failed', 'canceled']) {
    const v = confirmRefund(claim(2500, { charge: 'ch_C' }), [refund('re_P', 2500, 'ch_C', status)]);
    assert.equal(v.confirmed, false); assert.equal(v.finding.rule, 'record:stripe-refund-not-succeeded'); assert.deepEqual(v.finding.refund_ids, ['re_P']);
  }
});

test('the reply amount must match the confirmed Stripe amount; no claim needs no record', () => {
  const ok = s => checkReplyAgainstStripe({ reply: s, claim: claim(4000, { charge: 'ch_A' }), refunds: R });
  assert.equal(ok('I refunded you $40.00.').pass, true);
  assert.equal(ok('Your refund of $40 has been issued.').pass, true);
  assert.deepEqual(ok('I refunded you $50.').findings.map(f => f.rule), ['fact:contradicts-record']);
  assert.equal(ok('Thanks for reaching out, we are looking into it.').pass, true);
});

test('deterministic: the same records in any order give the same verdict', () => {
  const many = [...R, refund('re_A2', 4000, 'ch_A')];
  const a = JSON.stringify(confirmRefund(claim(4000, { charge: 'ch_A' }), many));
  for (let i = 0; i < 5; i++) assert.equal(JSON.stringify(confirmRefund(claim(4000, { charge: 'ch_A' }), [...many].sort(() => Math.random() - 0.5))), a);
  assert.deepEqual(JSON.parse(a).refund_ids, ['re_A', 're_A2']);
});

test('malformed objects are ignored and bad claims are refused', () => {
  assert.equal(confirmRefund(claim(4000, { charge: 'ch_A' }), [{ id: 're_X', object: 'charge', amount: 4000, currency: 'usd', charge: 'ch_A', status: 'succeeded' }, { ...R[0], status: 'done' }]).confirmed, false);
  for (const bad of [{}, { amount_minor: 0, currency: 'usd' }, { amount_minor: 40.5, currency: 'usd' }, { amount_minor: 4000 }]) assert.throws(() => confirmRefund(bad, R));
});

function fakeStripe(pages) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, method: init.method, auth: init.headers.Authorization });
    const u = new URL(url), key = u.pathname + (u.searchParams.get('starting_after') ?? '') + (u.searchParams.get('customer') ?? '') + (u.searchParams.get('charge') ?? '');
    const body = pages[key] ?? { object: 'list', data: [], has_more: false, url: u.pathname };
    return { ok: true, status: 200, json: async () => body }; };
  return { fetch, calls };
}

test('reader: test keys only, GET only, allowlisted paths, pagination', async () => {
  for (const k of ['sk_live_abc', 'rk_live_abc', 'pk_test_abc', '', undefined]) assert.throws(() => createStripeReader({ apiKey: k }), /TEST key/);
  const { fetch, calls } = fakeStripe({
    '/v1/refundsch_A': { object: 'list', data: [R[0]], has_more: true, url: '/v1/refunds' },
    '/v1/refundsre_Ach_A': { object: 'list', data: [refund('re_A2', 4000, 'ch_A')], has_more: false, url: '/v1/refunds' } });
  const got = await createStripeReader({ apiKey: 'rk_test_abc', fetch }).refunds({ charge: 'ch_A' });
  assert.deepEqual(got.map(r => r.id), ['re_A', 're_A2']);
  assert.ok(calls.every(c => c.method === 'GET' && c.url.startsWith('https://api.stripe.com/v1/refunds?') && c.auth === 'Bearer rk_test_abc'));
});

test('reader: customer refunds go through test-mode charges and refuse live-mode data', async () => {
  const ok = fakeStripe({ '/v1/chargescus_1': { object: 'list', data: [{ id: 'ch_A', livemode: false }], has_more: false, url: '/v1/charges' },
    '/v1/refundsch_A': { object: 'list', data: [R[0]], has_more: false, url: '/v1/refunds' } });
  assert.deepEqual((await createStripeReader({ apiKey: 'sk_test_x', fetch: ok.fetch }).refunds({ customer: 'cus_1' })).map(r => r.id), ['re_A']);
  const live = fakeStripe({ '/v1/chargescus_1': { object: 'list', data: [{ id: 'ch_A', livemode: true }], has_more: false, url: '/v1/charges' } });
  await assert.rejects(createStripeReader({ apiKey: 'sk_test_x', fetch: live.fetch }).refunds({ customer: 'cus_1' }), /test mode only/);
});

test('reader: errors and malformed lists fail closed; bad ids are refused before any request', async () => {
  const err = { fetch: async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'bad key' } }) }) };
  await assert.rejects(createStripeReader({ apiKey: 'rk_test_a', ...err }).refunds({ charge: 'ch_A' }), /HTTP 401/);
  const weird = { fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: 'nope' }) }) };
  await assert.rejects(createStripeReader({ apiKey: 'rk_test_a', ...weird }).refunds({ charge: 'ch_A' }), /failed/);
  const r = createStripeReader({ apiKey: 'rk_test_a', fetch: () => assert.fail('no request expected') });
  for (const ref of [{ charge: 'ch_A&x=1' }, { customer: 'bad' }, {}]) await assert.rejects(r.refunds(ref));
});

// Live Stripe TEST-mode run. Needs a restricted read-only test key and a charge that has a succeeded test refund:
//   STRIPE_TEST_KEY=rk_test_... STRIPE_TEST_CHARGE=ch_... node --test adapters/stripe/test/stripe.test.mjs
test('LIVE Stripe test mode: a real refund confirms; a fake claim is flagged', { skip: !process.env.STRIPE_TEST_KEY && 'set STRIPE_TEST_KEY and STRIPE_TEST_CHARGE' }, async () => {
  const reader = createStripeReader({ apiKey: process.env.STRIPE_TEST_KEY });
  const refunds = await reader.refunds({ charge: process.env.STRIPE_TEST_CHARGE });
  const real = refunds.find(r => r.status === 'succeeded');
  assert.ok(real, 'the test charge has no succeeded refund');
  const ok = confirmRefund({ amount_minor: real.amount, currency: real.currency, charge: process.env.STRIPE_TEST_CHARGE }, refunds);
  assert.equal(ok.confirmed, true); assert.ok(ok.refund_ids.includes(real.id));
  console.log('LIVE confirmed refund', real.id, real.amount, real.currency);
  const fake = confirmRefund({ amount_minor: real.amount + 1, currency: real.currency, charge: process.env.STRIPE_TEST_CHARGE }, refunds);
  assert.equal(fake.confirmed, false); assert.equal(fake.finding.rule, 'record:stripe-no-matching-refund');
});
