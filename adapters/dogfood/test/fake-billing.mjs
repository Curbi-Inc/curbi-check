// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Shared test double for the Gate 2 producer and corpus runner tests (not shipped behaviour).
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { keyScope, OPERATION_STATE } from '../src/producer.mjs';
const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');
export const KEY = 'ck_live_' + 'k'.repeat(43), ROTATED = 'ck_live_' + 'r'.repeat(43);   // built at runtime: not secrets
export const hex = s => createHash('sha256').update(s).digest('hex');

// A fake API that follows the production paid path (billing.mjs gate, billing-authority.mjs reservations): the key
// format and Idempotency-Key are checked before any reservation; a reservation is scoped to the key's hash and bound to
// sha256(raw body) (same scope + body replays unless expired/cancelled, a different body is 409); it is `reserved` for
// 5 minutes and becomes `outbox` on completion, which bills once and writes a check record; a revoked key is 401;
// case ids are cut to 60 characters. Optionally it serves the PROPOSED operation-state read for any scope of the same
// billing customer. `completions()` counts billable completions across all scopes.
export function fakeApi({ status, body, throwWith, keys = [KEY], opState = false, loseResponse = 0, dieBeforeComplete = 0 } = {}) {
  const calls = [], reservations = new Map(), records = [], keyTable = new Map(keys.map(k => [k, { hash: hex(k), revoked: false }]));
  let clock = Date.now(), completions = 0;
  const J = (b, st = 200) => new Response(typeof b === 'string' ? b : JSON.stringify(b), { status: st });
  const authKey = init => { const k = /^Bearer (ck_(?:live|test)_[A-Za-z0-9_-]{43})$/.exec(init.headers.authorization ?? '')?.[1]; const rec = k && keyTable.get(k);
    return rec && !rec.revoked ? { key: k, ...rec } : null; };
  const f = async (url, init = {}) => {
    calls.push({ url, init });
    if (throwWith) throw throwWith;
    if (status) return J(body ?? { error: { type: 'invalid_request', message: 'x' } }, status);
    const who = authKey(init);
    if (!who) return J({ error: { type: 'invalid_api_key', message: 'Unknown or revoked key.' } }, 401);
    if (url.includes('/v1/check-records'))
      return J({ object: 'curbi.key.check-records', records: records.filter(r => r.hash === who.hash).map(({ hash: _, ...r }) => r),
        nextCursor: null, coverageFrom: '2026-11-01T00:00:00Z', historicalComplete: false, meaning: 'x' });
    if (url.endsWith('/v1/operations/lookup')) {
      if (!opState) return J({ error: { type: 'not_found', message: 'x' } }, 404);
      const q = JSON.parse(init.body), owner = [...keyTable.entries()].find(([k]) => keyScope(k) === q.keyScope);
      if (!owner) return J({ error: { type: 'unknown_scope', message: 'x' } }, 404);
      const r = reservations.get(`${owner[1].hash}:${q.idempotencyKey}`);
      if (r && r.binding !== q.requestDigest) return J({ error: { type: 'idempotency_conflict', message: 'x' } }, 409);
      const state = !r ? 'none' : r.state === 'reserved' && r.expiresAt <= clock ? 'expired' : r.state;
      return J({ object: OPERATION_STATE, keyScope: q.keyScope, idempotencyKey: q.idempotencyKey, requestDigest: q.requestDigest,
        operationId: r ? 'op_' + hex(`${q.idempotencyKey}:${r.binding}`) : null, state, attempt: r?.attempt ?? null, expiresAt: r?.expiresAt ?? null,
        observedAt: new Date(clock).toISOString() });
    }
    const id = init.headers['idempotency-key'];
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id ?? '')) return J({ error: { type: 'invalid_request', message: 'Paid checks require a stable Idempotency-Key.' } }, 400);
    const binding = hex(init.body), name = `${who.hash}:${id}`, prior = reservations.get(name);
    if (prior && prior.binding !== binding) return J({ error: { type: 'idempotency_conflict', message: 'x' } }, 409);
    if (prior?.state === 'reserved' && prior.expiresAt <= clock) prior.state = 'expired';
    const fresh = !prior || ['expired', 'cancelled'].includes(prior.state);
    if (fresh) reservations.set(name, { binding, state: 'reserved', expiresAt: clock + 300000, attempt: (prior?.attempt ?? 0) + 1 });
    const resv = reservations.get(name), req = JSON.parse(init.body);
    const results = req.cases.map((c, i) => { const r = runCheck({ policy: req.policy, reply: c.reply });
      return { id: typeof c.id === 'string' ? c.id.slice(0, 60) : String(i), recordTrust: r.recordTrust, pass: r.pass, findings: r.findings, proof: r.proof }; });
    if (dieBeforeComplete > 0) { dieBeforeComplete--; throw new TypeError('worker lost before completion'); }   // reserved, never completed
    if (resv.state === 'reserved') { resv.state = 'outbox'; completions += req.cases.length;
      for (const [i, r] of results.entries()) records.push({ hash: who.hash, object: 'curbi.managed.check-record.v1', id: 'cr_' + hex(`${who.hash}:${i}`),
        operationId: 'op_' + hex(`${id}:${binding}`), replyIndex: i, completedAt: new Date(clock).toISOString(), pass: r.pass, findingsCount: r.findings.length,
        resultDigest: hex(JSON.stringify(r)), requestDigest: binding, sourceSha: null, signed: false }); }
    if (loseResponse > 0) { loseResponse--; throw new TypeError('socket hang up'); }                               // billed, response lost
    return J({ object: 'check.batch', version: '2026-11-01', recordTrust: 'caller_supplied_unverified', pass: results.every(r => r.pass), results });
  };
  f.calls = calls; f.records = records; f.completions = () => completions; f.billed = () => completions;
  f.rotate = (from, to) => { keyTable.get(from).revoked = true; keyTable.set(to, { hash: hex(to), revoked: false }); };
  f.advance = ms => { clock += ms; };
  f.now = () => clock;
  f.posts = () => calls.filter(c => c.url.endsWith('/v1/check')).length;
  return f;
}
