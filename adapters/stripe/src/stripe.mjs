// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Stripe records adapter: confirms an agent's refund claim against Stripe's own Refund objects.
//
// Field names follow Stripe's published OpenAPI spec (github.com/stripe/openapi, spec3.json, 2026-09-30.endive):
//   refund: id, object="refund", amount (integer, minor units), currency, charge, payment_intent, status
//           (pending | requires_action | succeeded | failed | canceled), created.
//   GET /v1/refunds filters: charge, payment_intent, created, limit (1-100), starting_after.
//   GET /v1/charges filters: customer, ...; charge has livemode.
// Read-only and test-mode only: the reader issues GET requests to two allowlisted paths and refuses any key that is
// not a test key. It never creates, charges or refunds. The confirmation is deterministic: same refunds + same claim
// give the same verdict. A Stripe read is the merchant's provider record, not a Curbi-signed receipt.
import { createRequire } from 'node:module';
const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');

export const STRIPE_BASE = 'https://api.stripe.com';
export const LIMITS = Object.freeze({ pageSize: 100, maxPages: 10 });
const REFUND_STATUS = ['pending', 'requires_action', 'succeeded', 'failed', 'canceled'];
const fail = m => { throw new Error('stripe adapter: ' + m); };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID = { charge: /^(ch|py)_[A-Za-z0-9]{1,250}$/, payment_intent: /^pi_[A-Za-z0-9]{1,250}$/, customer: /^cus_[A-Za-z0-9]{1,250}$/ };

export function createStripeReader({ apiKey, fetch: fetcher = globalThis.fetch, base = STRIPE_BASE } = {}) {
  // Test mode only. rk_ = restricted key (preferred: grant read on charges and refunds only).
  if (typeof apiKey !== 'string' || !/^(rk|sk)_test_[A-Za-z0-9]+$/.test(apiKey)) fail('a Stripe TEST key (rk_test_ or sk_test_) is required; live keys are refused');
  async function list(path, params) {
    if (!['/v1/refunds', '/v1/charges'].includes(path)) fail('path outside the read-only allowlist');
    const out = [];
    let after;
    for (let page = 0; page < LIMITS.maxPages; page++) {
      const q = new URLSearchParams({ ...params, limit: String(LIMITS.pageSize), ...(after ? { starting_after: after } : {}) });
      const r = await fetcher(base + path + '?' + q, { method: 'GET', headers: { Authorization: 'Bearer ' + apiKey }, redirect: 'error' });
      const body = await r.json().catch(() => null);
      if (!r.ok || !isObj(body) || body.object !== 'list' || !Array.isArray(body.data) || typeof body.has_more !== 'boolean') fail(`GET ${path} failed (HTTP ${r.status})`);
      out.push(...body.data);
      if (!body.has_more || !body.data.length) return out;
      after = body.data[body.data.length - 1].id;
    }
    fail(`more than ${LIMITS.maxPages * LIMITS.pageSize} objects; narrow the query`);
  }
  return {
    // One of: { charge }, { payment_intent }, { customer }. Optional created: { gte, lte } (unix seconds).
    async refunds(ref) {
      if (!isObj(ref)) fail('reference required');
      const created = ref.created;
      const window = isObj(created) ? Object.fromEntries(['gt', 'gte', 'lt', 'lte'].filter(k => Number.isSafeInteger(created[k])).map(k => [`created[${k}]`, String(created[k])])) : {};
      if (ref.charge) { if (!ID.charge.test(ref.charge)) fail('bad charge id'); return list('/v1/refunds', { charge: ref.charge, ...window }); }
      if (ref.payment_intent) { if (!ID.payment_intent.test(ref.payment_intent)) fail('bad payment_intent id'); return list('/v1/refunds', { payment_intent: ref.payment_intent, ...window }); }
      if (ref.customer) {
        if (!ID.customer.test(ref.customer)) fail('bad customer id');
        const charges = await list('/v1/charges', { customer: ref.customer });
        if (charges.some(c => c.livemode !== false)) fail('a live-mode charge was returned; test mode only');
        const all = [];
        for (const c of charges) all.push(...await list('/v1/refunds', { charge: c.id, ...window }));
        return all;
      }
      fail('one of charge, payment_intent or customer is required');
    },
  };
}

// claim: { amount_minor, currency, charge and/or payment_intent }: at least one reference is required.  refunds: Stripe Refund objects already read.
export function confirmRefund(claim, refunds) {
  if (!isObj(claim) || !Number.isSafeInteger(claim.amount_minor) || claim.amount_minor <= 0 || typeof claim.currency !== 'string') fail('claim needs amount_minor (positive integer) and currency');
  if (!Array.isArray(refunds)) fail('refunds must be an array of Stripe Refund objects');
  for (const k of ['charge', 'payment_intent']) if (claim[k] !== undefined && (typeof claim[k] !== 'string' || !ID[k].test(claim[k]))) fail(`claim.${k}: a Stripe ${k} id`);
  // Amount and currency alone never identify a refund: the claim must name the charge or the payment intent.
  if (!claim.charge && !claim.payment_intent) return { confirmed: false, refund_ids: [],
    finding: { rule: 'record:stripe-claim-reference-required', why: 'A refund claim must name the Stripe charge or payment intent; amount and currency alone do not identify a refund.' } };
  const cur = claim.currency.toLowerCase();
  const valid = refunds.filter(r => isObj(r) && r.object === 'refund' && typeof r.id === 'string' && Number.isSafeInteger(r.amount) && typeof r.currency === 'string' && REFUND_STATUS.includes(r.status));
  const ref = x => (isObj(x) ? x.id : x);
  const same = r => r.amount === claim.amount_minor && r.currency.toLowerCase() === cur &&
    (!claim.charge || ref(r.charge) === claim.charge) && (!claim.payment_intent || ref(r.payment_intent) === claim.payment_intent);
  const matches = valid.filter(same).sort((a, b) => a.id < b.id ? -1 : 1);
  const succeeded = matches.filter(r => r.status === 'succeeded');
  if (succeeded.length) return { confirmed: true, refund_ids: succeeded.map(r => r.id), finding: null };
  const pending = matches.filter(r => r.status !== 'succeeded');
  return { confirmed: false, refund_ids: [],
    finding: pending.length
      ? { rule: 'record:stripe-refund-not-succeeded', refund_ids: pending.map(r => r.id), why: `Stripe has a matching refund but its status is ${[...new Set(pending.map(r => r.status))].join('/')}, not succeeded.` }
      : { rule: 'record:stripe-no-matching-refund', why: `No succeeded Stripe refund of ${claim.amount_minor} ${cur}${claim.charge ? ' on ' + claim.charge : ''}${claim.payment_intent ? ' for ' + claim.payment_intent : ''} in the records read.` } };
}

// The checker compares a money fact as text. Emit the confirmed amount in the form the reply used when it is the same
// number ("$40" or "$40.00"), otherwise in canonical form, so equal amounts never contradict and unequal ones always do.
function moneyAsSaid(reply, minor) {
  const at = /\brefund/i.exec(reply), near = at ? reply.slice(at.index, at.index + 80) : '';
  const said = /\$\s?\d[\d,]*(?:\.\d{1,2})?/.exec(near);
  if (said && Math.round(parseFloat(said[0].replace(/[$\s,]/g, '')) * 100) === minor) return said[0];
  return '$' + (minor % 100 ? (minor / 100).toFixed(2) : String(minor / 100));
}

// The checker wiring: Stripe is the records source for the refund operation. The reply is checked by the unchanged
// Curbi checker; billing.refund is DONE only when Stripe confirms the claimed refund, and the confirmed amount is
// recorded as a money fact next to "refund" so a wrong amount in the reply is also caught.
export function checkReplyAgainstStripe({ reply, claim, refunds, policy = {} }) {
  if (!isObj(policy)) fail('policy must be an object');
  const stripe = confirmRefund(claim, refunds);
  const record = { effects: stripe.confirmed ? [{ operation: 'billing.refund', status: 'DONE' }] : [],
    facts: stripe.confirmed && typeof reply === 'string' ? [{ near: 'refund', kind: 'money', value: moneyAsSaid(reply, claim.amount_minor) }] : [] };
  // A refund amount is not a price: unattributed dollar figures are allowed unless the caller's policy says otherwise.
  const result = runCheck({ policy: { unknownAmounts: 'allow', ...policy, actions: { refunded: 'billing.refund', ...(policy.actions ?? {}) } }, reply, record });
  return { ...result, recordSource: 'stripe_api_read_test_mode',
    stripe: { confirmed: stripe.confirmed, refund_ids: stripe.refund_ids, ...(stripe.finding ? { finding: stripe.finding } : {}) },
    notes: ['Stripe test-mode read by the caller\'s key: the merchant\'s provider record, not a Curbi-signed receipt.', 'Unsigned.'] };
}
