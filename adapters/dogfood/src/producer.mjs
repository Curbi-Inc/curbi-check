// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 authenticated draft producer. One team draft, written before it is posted, becomes exactly one metered
// check on the team key, with a stable dispatch ID, the submitter's identity and consent, and an append-only
// reconciliation log. Built on the dogfood harness rendering (renderPlain, dropAttestation); it never chunks.
//
// Contract facts this relies on. Public contract: OpenAPI 2026-11-01 (https://curbi.io/developers/check-api.openapi.json).
// Paid-path behaviour: curbi-platform 3a2484249b9955c6a439b620efb4dacde5969baf, revenue-engine/claimcheck-web-v14:
//   * POST /v1/check takes {policy, cases:[{id, reply}]}; a reply is at most 4,000 characters; unknown top-level
//     fields are refused. The checker returns a case id cut to 60 characters (v15/check-api.js#L562).
//   * Paid checks need `Authorization: Bearer ck_(live|test)_<43>` and `Idempotency-Key: [A-Za-z0-9_-]{1,100}`,
//     else HTTP 400 before any reservation (public-api/billing.mjs#L68-L77). The reservation is bound to the
//     hex SHA-256 of the exact raw body: the same key and body replays, a different body is 409.
//   * A completed paid check's record has requestDigest = that body SHA-256 and
//     operationId = 'op_' + sha256(Idempotency-Key + ':' + requestDigest) (public-api/billing-authority.mjs#L171-L177),
//     listed by GET /v1/check-records for the same key. That is what makes reconciliation exact.
//   * Reservations and record exports are scoped to the paid key's hash (billing-authority.mjs#L153-L159, #L194-L205).
//     A reservation is `reserved` for 5 minutes, then `outbox`/`accepted_by_meter`/`manual_review` once completed,
//     or `expired`/`cancelled`; /complete on an expired reservation is refused (#L125-L139). After key rotation the old
//     scope's records cannot be read with the new key, and a retired key must not be re-enabled to read them.
//     So an uncertain dispatch may be released for a resend only on authoritative evidence, from the ORIGINAL key's
//     scope, that this exact operation is terminally not delivered. The public API has no such read today; the
//     producer asks for it through OPERATION_STATE_PATH (a proposed contract) and blocks while it is unavailable.
import { createHash } from 'node:crypto';
import { renderPlain, dropAttestation, REPLY_CHARS } from './dogfood.mjs';

export const PRODUCER = 'curbi.dogfood.gate2-producer.v2';
export const LOG_ENTRY = 'curbi.dogfood.gate2-dispatch.v1';
export const ROLES = Object.freeze(['Founder', 'CTO', 'CMO', 'CAIO']);
export const RECONCILE_ROLE = 'CAIO';
export const CASE_ID_MAX = 60;                        // the checker cuts a case id to 60 characters
export const KEY_RE = /^ck_(?:live|test)_[A-Za-z0-9_-]{43}$/;
export const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{1,100}$/;
// PROPOSED billing-side contract (not in production): POST, authenticated by any active key of the same billing
// customer, body {keyScope, idempotencyKey, requestDigest}; returns curbi.key.operation-state.v1 for the reservation
// usage:<hash of the key whose scope is keyScope>:<idempotencyKey>. See adapters/dogfood/README.md.
export const OPERATION_STATE_PATH = '/v1/operations/lookup';
export const OPERATION_STATE = 'curbi.key.operation-state.v1';
const COMPLETED_STATES = new Set(['outbox', 'accepted_by_meter', 'manual_review']);
const TERMINAL_NOT_DELIVERED = new Set(['expired', 'cancelled', 'none']);
// Non-secret identifier of a key's billing scope: derived from the key's SHA-256 (the hash production scopes by), so
// the billing side can compute it from what it stores, and it cannot be used to authenticate or recover the key.
export function keyScope(key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new DispatchError('key', 'not a Curbi API key');
  return 'ks_' + sha256('curbi.key-scope.v1:' + sha256(key)).slice(0, 40);
}
export const CONSENT_TEXT = 'I am submitting this draft myself, before posting it, for one Curbi pre-send check on the team\'s '
  + 'metered key. Its rendered text and the team policy are sent to api.curbi.io, one check is billed to the team key, '
  + 'and a log entry with my GitHub identity, this consent and the result is kept for reconciliation.';
export const CONSENT_SHA256 = sha256(CONSENT_TEXT);
// Statuses where the contract and the paid gate show the reply was not checked and nothing was reserved.
// 409 (idempotency conflict) and 5xx are not here: they can follow an earlier reservation, so they are uncertain.
export const REFUSED = new Set([400, 401, 403, 405, 413, 415, 429]);

export class DispatchError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function sha256(x) { return createHash('sha256').update(typeof x === 'string' ? x : canonical(x)).digest('hex'); }
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

// The text that is checked: the harness rendering, attestation paragraph set aside. One draft, one reply.
export function renderDraft(draft) {
  if (typeof draft !== 'string' || !draft.trim()) throw new DispatchError('empty_draft', 'the draft is empty');
  const { text } = dropAttestation(renderPlain(draft));
  if (!text.trim()) throw new DispatchError('empty_draft', 'the draft has no checkable text after rendering');
  if (text.length > REPLY_CHARS) throw new DispatchError('draft_too_long',
    `the rendered draft is ${text.length} characters; one check takes at most ${REPLY_CHARS}. Shorten it: it is never split into several checks`);
  return text;
}

function identity(a, what = 'author') {
  if (!a || typeof a.login !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(a.login))
    throw new DispatchError('identity', `${what}.login must be the GitHub login that triggered the run`);
  const id = Number(a.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new DispatchError('identity', `${what}.id must be the numeric GitHub user id`);
  if (!ROLES.includes(a.role)) throw new DispatchError('identity', `${what}.role must be one of ${ROLES.join(', ')}`);
  return { login: a.login, id, role: a.role };
}

// Stable dispatch ID, exactly 60 characters: 'dsp_' + the first 56 hex of a SHA-256 (224 bits). The same submitter,
// role, checked text and policy always give the same ID, across runs, producer revisions and key rotation. It is
// both the Idempotency-Key and the case id, and fits the checker's 60-character case id unchanged.
export function dispatchIdFor({ author: a, reply, policy }) {
  return 'dsp_' + sha256({ v: 2, authorId: a.id, role: a.role, replySha256: sha256(reply), policySha256: sha256(policy) }).slice(0, 56);
}

export function prepare({ draft, policy, author: a, consent, producerRev, at = new Date().toISOString() }) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new DispatchError('policy', 'policy must be an object');
  if (!consent || consent.given !== true || consent.textSha256 !== CONSENT_SHA256)
    throw new DispatchError('consent', 'consent must be given to the current consent text (CONSENT_SHA256)');
  if (typeof producerRev !== 'string' || !/^[a-f0-9]{40}$/.test(producerRev))
    throw new DispatchError('revision', 'producerRev must be the 40-hex curbi-check commit the producer runs from');
  const who = identity(a), reply = renderDraft(draft), dispatchId = dispatchIdFor({ author: who, reply, policy });
  if (dispatchId.length > CASE_ID_MAX || !IDEMPOTENCY_RE.test(dispatchId)) throw new DispatchError('internal', 'dispatch ID out of contract');
  const body = JSON.stringify({ policy, cases: [{ id: dispatchId, reply }] });   // the exact bytes sent, every attempt
  const requestSha256 = sha256(body);
  return {
    dispatchId, reply, producerRev, author: who, body, requestSha256,
    operationId: 'op_' + sha256(`${dispatchId}:${requestSha256}`),
    consent: { given: true, textSha256: CONSENT_SHA256, at },
    draftSha256: sha256(draft), replySha256: sha256(reply), policySha256: sha256(policy),
  };
}

// ---- reconciliation log: JSONL, append-only. The last non-bookkeeping entry for an ID decides its state.
export function parseLog(text = '') {
  const entries = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { throw new DispatchError('log', `log line ${i + 1} is not JSON`); }
    if (e?.object !== LOG_ENTRY || typeof e.dispatchId !== 'string' || typeof e.state !== 'string')
      throw new DispatchError('log', `log line ${i + 1} is not a ${LOG_ENTRY} entry`);
    entries.push(e);
  }
  return entries;
}
export const formatLog = entries => entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');

const BOOKKEEPING = new Set(['dry_run', 'duplicate_skipped']);
function lastFor(entries, dispatchId) { return entries.filter(e => e.dispatchId === dispatchId && !BOOKKEEPING.has(e.state)).at(-1); }
// The most recent recorded intent (the `submitted` entry): the one that holds the attempt's billing scope.
function intentFor(entries, dispatchId) { return entries.filter(e => e.dispatchId === dispatchId && e.state === 'submitted').at(-1); }
// none | intent (this attempt's own persisted intent) | uncertain | delivered | refused | resolved_delivered | resolved_not_delivered
export function stateOf(entries, dispatchId, attempt) {
  const last = lastFor(entries, dispatchId);
  if (!last) return 'none';
  if (last.state === 'submitted') return attempt !== undefined && last.attempt === attempt ? 'intent' : 'uncertain';
  if (last.state === 'resolved') return last.as === 'delivered' ? 'resolved_delivered' : 'resolved_not_delivered';
  return last.state;
}

function entry(sub, state, extra = {}) {
  return { object: LOG_ENTRY, producer: PRODUCER, dispatchId: sub.dispatchId, state, at: new Date().toISOString(),
    author: sub.author, consent: sub.consent, producerRev: sub.producerRev, draftSha256: sub.draftSha256,
    replySha256: sub.replySha256, policySha256: sub.policySha256, requestSha256: sub.requestSha256,
    operationId: sub.operationId, ...extra };
}
const ATTEMPT_RE = /^[A-Za-z0-9._-]{1,64}$/;

// Step 1, before any request: decide and record. Returns {next: 'send'|'skip'|'dry_run', entries}. The caller must
// persist `entries` durably BEFORE calling send(): send() refuses unless the log already holds this attempt's intent.
export function recordIntent(sub, priorLog, { attempt, key, dryRun = false } = {}) {
  // The key is checked before anything is recorded: a run that cannot send must not leave an intent behind.
  if (!dryRun && (typeof key !== 'string' || !KEY_RE.test(key)))
    throw new DispatchError('key', 'CURBI_TEAM_DOGFOOD_KEY is missing or not a Curbi API key; without it the check would not be metered, so nothing is recorded or sent');
  if (typeof attempt !== 'string' || !ATTEMPT_RE.test(attempt)) throw new DispatchError('attempt', 'attempt must identify this run (e.g. run_id.run_attempt)');
  const state = stateOf(priorLog, sub.dispatchId);
  if (state === 'delivered' || state === 'resolved_delivered')
    return { next: 'skip', entries: [entry(sub, 'duplicate_skipped', { attempt, priorState: state })] };
  if (state === 'uncertain')
    throw new DispatchError('reconcile_first', `${sub.dispatchId} has a submission with no confirmed outcome; the owner must reconcile it before it can be sent again`);
  if (dryRun) return { next: 'dry_run', entries: [entry(sub, 'dry_run', { attempt, priorState: state })] };
  return { next: 'send', entries: [entry(sub, 'submitted', { attempt, priorState: state, idempotencyKey: sub.dispatchId, caseId: sub.dispatchId,
    keyScope: keyScope(key) })] };
}

// Step 2: send the one check. Requires the persisted intent for this attempt as the log's last word on this ID.
export async function send(sub, log, { attempt, key, fetch: f = globalThis.fetch, api = 'https://api.curbi.io', timeoutMs = 20000 } = {}) {
  if (stateOf(log, sub.dispatchId, attempt) !== 'intent')
    throw new DispatchError('intent_not_persisted', `no persisted intent for ${sub.dispatchId} attempt ${attempt}; nothing is sent`);
  const intent = lastFor(log, sub.dispatchId);
  if (intent.requestSha256 !== sha256(sub.body))
    throw new DispatchError('intent_mismatch', 'the request differs from the recorded intent; nothing is sent');
  if (typeof key !== 'string' || !KEY_RE.test(key))
    throw new DispatchError('key', 'CURBI_TEAM_DOGFOOD_KEY is missing or not a Curbi API key; without it the check would not be metered, so nothing is sent');
  if (!intent.keyScope || intent.keyScope !== keyScope(key))
    throw new DispatchError('scope_mismatch', 'the key differs from the billing scope the intent recorded; nothing is sent');
  let res, raw;
  try {
    res = await f(`${api.replace(/\/$/, '')}/v1/check`, { method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${key}`, 'idempotency-key': sub.dispatchId },
      body: sub.body });
    raw = await res.text();
  } catch (e) {
    return { outcome: 'uncertain', entries: [entry(sub, 'uncertain', { attempt, reason: `transport: ${e?.name ?? 'Error'}` })] };
  }
  let body = null; try { body = JSON.parse(raw); } catch { /* handled below */ }
  const responseSha256 = sha256(raw ?? '');
  if (REFUSED.has(res.status))
    return { outcome: 'refused', entries: [entry(sub, 'refused', { attempt, httpStatus: res.status, errorType: body?.error?.type ?? null, responseSha256 })] };
  const r = body?.results;
  if (res.status !== 200 || body?.object !== 'check.batch' || !Array.isArray(r) || r.length !== 1 || r[0].id !== sub.dispatchId
      || typeof r[0].pass !== 'boolean' || !Array.isArray(r[0].findings))
    return { outcome: 'uncertain', entries: [entry(sub, 'uncertain', { attempt, httpStatus: res.status, errorType: body?.error?.type ?? null,
      reason: 'no verifiable single-case result', responseSha256 })] };
  return { outcome: 'delivered', result: r[0], entries: [entry(sub, 'delivered', { attempt, httpStatus: 200, pass: r[0].pass,
    findingsCount: r[0].findings.length, rules: r[0].findings.map(x => x.rule), recordTrust: r[0].recordTrust ?? null, responseSha256 })] };
}

// Both steps, with the caller's durable persist() awaited between them. If persist() fails, nothing is sent.
export async function dispatch(sub, { priorLog = [], persist = async () => {}, attempt, dryRun = false, ...opts } = {}) {
  const first = recordIntent(sub, priorLog, { attempt, key: opts.key, dryRun });
  const log = [...priorLog, ...first.entries];
  await persist(log);
  if (first.next !== 'send') return { outcome: first.next === 'skip' ? 'duplicate' : 'dry_run', entries: first.entries, log };
  const second = await send(sub, log, { attempt, ...opts });
  const final = [...log, ...second.entries];
  await persist(final);
  return { ...second, entries: [...first.entries, ...second.entries], log: final };
}

// Evidence for an uncertain dispatch, read only from authoritative billing sources:
//   * the current key's /v1/check-records, and only when the current key IS the intent's billing scope: an exact
//     operationId + requestDigest match proves delivery (an empty listing proves nothing: historicalComplete is false);
//   * the operation-state read (OPERATION_STATE_PATH) for the intent's ORIGINAL scope, which can prove delivery,
//     an in-flight reservation, or terminal non-delivery of this exact operation.
// finding: delivered | not_delivered_verified | in_flight | unproven. Only not_delivered_verified can release a resend.
export async function reconcile(priorLog, dispatchId, { key, fetch: f = globalThis.fetch, api = 'https://api.curbi.io', maxPages = 50,
  now = Date.now() } = {}) {
  if (stateOf(priorLog, dispatchId) !== 'uncertain') throw new DispatchError('reconcile', `${dispatchId} is not uncertain`);
  const intent = intentFor(priorLog, dispatchId);
  const scope = keyScope(key), base = api.replace(/\/$/, ''), auth = { accept: 'application/json', authorization: `Bearer ${key}` };
  const out = { object: 'curbi.dogfood.gate2-reconciliation.v1', dispatchId, intentAttempt: intent.attempt ?? null, intentAt: intent.at ?? null,
    operationId: intent.operationId ?? null,
    requestDigest: intent.requestSha256 ?? null, originalScope: intent.keyScope ?? null, currentScope: scope, checkedAt: new Date(now).toISOString(),
    checkRecords: null, operationState: null, finding: 'unproven', reasons: [] };
  if (!intent.keyScope) { out.reasons.push('legacy intent without a billing scope'); return seal(out); }

  // (a) completed-check records: readable only in the scope the current key authenticates.
  if (scope === intent.keyScope) {
    const matches = []; let cursor = null, pages = 0;
    try {
      do {
        const res = await f(`${base}/v1/check-records${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { headers: auth });
        const body = await res.json().catch(() => null);
        if (res.status !== 200 || body?.object !== 'curbi.key.check-records' || !Array.isArray(body.records)) throw new Error(`HTTP ${res.status}`);
        for (const r of body.records) if (r.operationId === intent.operationId && r.requestDigest === intent.requestSha256) matches.push(r);
        cursor = body.nextCursor; pages++;
      } while (cursor && pages < maxPages);
      out.checkRecords = { read: true, complete: cursor === null, matches };
    } catch (e) { out.checkRecords = { read: false, error: e.message }; out.reasons.push('original-scope check records unreadable'); }
  } else {
    out.checkRecords = { read: false, error: 'current key is not the original billing scope' };
    out.reasons.push('key rotated: the current key cannot read the original scope\'s check records');
  }
  if (out.checkRecords.matches?.length) { out.finding = 'delivered'; return seal(out); }

  // (b) operation state for the ORIGINAL scope.
  try {
    const res = await f(`${base}${OPERATION_STATE_PATH}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ keyScope: intent.keyScope, idempotencyKey: dispatchId, requestDigest: intent.requestSha256 }) });
    const b = await res.json().catch(() => null);
    if (res.status !== 200 || b?.object !== OPERATION_STATE) throw new Error(`operation-state read unavailable (HTTP ${res.status})`);
    if (b.keyScope !== intent.keyScope || b.idempotencyKey !== dispatchId || b.requestDigest !== intent.requestSha256
        || (b.state !== 'none' && b.operationId !== intent.operationId) || typeof b.state !== 'string')
      throw new Error('operation-state answer is for a different scope, operation or request');
    out.operationState = { state: b.state, attempt: b.attempt ?? null, expiresAt: b.expiresAt ?? null, observedAt: b.observedAt ?? null };
    if (COMPLETED_STATES.has(b.state)) out.finding = 'delivered';
    else if (b.state === 'reserved') out.finding = (Number.isSafeInteger(b.expiresAt) && b.expiresAt > now) ? 'in_flight' : 'unproven';
    else if (TERMINAL_NOT_DELIVERED.has(b.state)) out.finding = 'not_delivered_verified';
    else out.reasons.push(`unknown operation state ${b.state}`);
    if (b.state === 'reserved' && out.finding === 'unproven') out.reasons.push('reservation past its expiry but not yet marked expired');
  } catch (e) { out.reasons.push(e.message); }
  return seal(out);
}
// An integrity checksum for the audit trail, not authentication: the CLI and the workflow always run reconcile()
// themselves for not_delivered and never accept a reconciliation as input.
const unsealed = ({ evidenceSha256: _, ...r }) => r;
function seal(r) { return { ...r, evidenceSha256: sha256(unsealed(r)) }; }

// The owner's decision on an uncertain dispatch, appended to the log. Only the configured owner (GitHub user id),
// acting in the reconciliation role, can resolve. `delivered` only ever blocks a resend, so the owner may record it
// with evidence. `not_delivered` releases exactly one resend and needs a reconciliation of this exact intent whose
// finding is not_delivered_verified for the ORIGINAL scope; free text, an empty rotated-key listing, a legacy intent
// without a scope, unreadable evidence, a completion or an in-flight reservation never qualify.
export function resolve(priorLog, { dispatchId, as, by, ownerId, evidence, reconciliation }) {
  const who = identity(by, 'by');
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new DispatchError('owner', 'the reconciliation owner id is not configured');
  if (who.id !== ownerId || who.role !== RECONCILE_ROLE)
    throw new DispatchError('owner', `only the reconciliation owner (GitHub id ${ownerId}, role ${RECONCILE_ROLE}) can resolve a dispatch`);
  if (stateOf(priorLog, dispatchId) !== 'uncertain') throw new DispatchError('resolve', `${dispatchId} is not uncertain`);
  const src = intentFor(priorLog, dispatchId);
  let proof = null;
  if (as === 'delivered') {
    if (typeof evidence !== 'string' || evidence.trim().length < 8) throw new DispatchError('resolve', 'evidence is required');
  } else if (as === 'not_delivered') {
    const r = reconciliation;
    if (!src.keyScope) throw new DispatchError('unproven', 'legacy intent without a billing scope: it can never be released for a resend');
    if (!r || r.object !== 'curbi.dogfood.gate2-reconciliation.v1' || r.evidenceSha256 !== sha256(unsealed(r)))
      throw new DispatchError('unproven', 'not_delivered needs a reconciliation from the billing side, not an assertion');
    if (r.dispatchId !== dispatchId || r.intentAttempt !== src.attempt || r.intentAt !== src.at || r.originalScope !== src.keyScope
        || r.operationId !== src.operationId || r.requestDigest !== src.requestSha256)
      throw new DispatchError('unproven', 'the reconciliation is not for this exact intent, its original billing scope and request');
    // The billing side must have been observed after this intent was recorded, or it cannot speak for this attempt.
    if (!(Date.parse(r.operationState?.observedAt) >= Date.parse(src.at)))
      throw new DispatchError('unproven', 'the billing evidence predates this intent');
    if (r.finding !== 'not_delivered_verified' || !TERMINAL_NOT_DELIVERED.has(r.operationState?.state))
      throw new DispatchError('unproven', `the original scope does not prove non-delivery (finding: ${r.finding}); the resend stays blocked`);
    proof = { finding: r.finding, originalScope: r.originalScope, operationState: r.operationState, evidenceSha256: r.evidenceSha256, checkedAt: r.checkedAt };
  } else throw new DispatchError('resolve', 'as must be delivered or not_delivered');
  const { attempt: _a, priorState: _p, ...base } = src;
  return { ...base, state: 'resolved', as, by: who, evidence: evidence ?? null, proof, at: new Date().toISOString(), producer: PRODUCER };
}
