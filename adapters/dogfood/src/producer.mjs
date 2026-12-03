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
import { createHash } from 'node:crypto';
import { renderPlain, dropAttestation, REPLY_CHARS } from './dogfood.mjs';

export const PRODUCER = 'curbi.dogfood.gate2-producer.v2';
export const LOG_ENTRY = 'curbi.dogfood.gate2-dispatch.v1';
export const ROLES = Object.freeze(['Founder', 'CTO', 'CMO', 'CAIO']);
export const RECONCILE_ROLE = 'CAIO';
export const CASE_ID_MAX = 60;                        // the checker cuts a case id to 60 characters
export const KEY_RE = /^ck_(?:live|test)_[A-Za-z0-9_-]{43}$/;
export const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{1,100}$/;
export const CONSENT_TEXT = 'I am submitting this draft myself, before posting it, for one Curbi pre-send check on the team\'s '
  + 'metered key. Its rendered text and the team policy are sent to api.curbi.io, one check is billed to the team key, '
  + 'and a log entry with my GitHub identity, this consent and the result is kept for reconciliation.';
export const CONSENT_SHA256 = sha256(CONSENT_TEXT);
// Statuses where the contract and the paid gate show the reply was not checked and nothing was reserved.
// 409 (idempotency conflict) and 5xx are not here: they can follow an earlier reservation, so they are uncertain.
const REFUSED = new Set([400, 401, 403, 405, 413, 415, 429]);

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
  return { next: 'send', entries: [entry(sub, 'submitted', { attempt, priorState: state, idempotencyKey: sub.dispatchId, caseId: sub.dispatchId })] };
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

// The owner's decision on an uncertain dispatch, appended to the log. Only the configured owner (GitHub user id),
// acting in the reconciliation role, can resolve, and evidence is required.
export function resolve(priorLog, { dispatchId, as, by, ownerId, evidence }) {
  const who = identity(by, 'by');
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new DispatchError('owner', 'the reconciliation owner id is not configured');
  if (who.id !== ownerId || who.role !== RECONCILE_ROLE)
    throw new DispatchError('owner', `only the reconciliation owner (GitHub id ${ownerId}, role ${RECONCILE_ROLE}) can resolve a dispatch`);
  if (stateOf(priorLog, dispatchId) !== 'uncertain') throw new DispatchError('resolve', `${dispatchId} is not uncertain`);
  if (!['delivered', 'not_delivered'].includes(as)) throw new DispatchError('resolve', 'as must be delivered or not_delivered');
  if (typeof evidence !== 'string' || evidence.trim().length < 8) throw new DispatchError('resolve', 'evidence is required');
  const src = lastFor(priorLog, dispatchId);
  return { ...src, state: 'resolved', as, by: who, evidence, at: new Date().toISOString(), producer: PRODUCER };
}

// Reads the key's completed-check records and matches the uncertain dispatch exactly: a record whose operationId and
// requestDigest equal the ones the intent recorded is that request, completed and billed. No match across a complete
// listing means no completion is recorded for it. Either way the owner records the decision with resolve().
export async function reconcile(priorLog, dispatchId, { key, fetch: f = globalThis.fetch, api = 'https://api.curbi.io', maxPages = 50 } = {}) {
  const sub = lastFor(priorLog, dispatchId);
  if (!sub || !['submitted', 'uncertain'].includes(sub.state)) throw new DispatchError('reconcile', `${dispatchId} is not uncertain`);
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new DispatchError('key', 'reconciliation reads /v1/check-records with the team key');
  const matches = []; let cursor = null, pages = 0, complete = false, coverageFrom = null, historicalComplete = null;
  do {
    const res = await f(`${api.replace(/\/$/, '')}/v1/check-records${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
      { headers: { accept: 'application/json', authorization: `Bearer ${key}` } });
    const body = await res.json().catch(() => null);
    if (res.status !== 200 || body?.object !== 'curbi.key.check-records' || !Array.isArray(body.records))
      throw new DispatchError('reconcile', `check-records read failed: HTTP ${res.status}`);
    coverageFrom = body.coverageFrom ?? null; historicalComplete = body.historicalComplete ?? null;
    for (const r of body.records) if (r.operationId === sub.operationId && r.requestDigest === sub.requestSha256) matches.push(r);
    cursor = body.nextCursor; pages++; complete = cursor === null;
  } while (cursor && pages < maxPages);
  const finding = matches.length ? 'delivered' : complete ? 'no_record' : 'incomplete_listing';
  return { dispatchId, operationId: sub.operationId, requestDigest: sub.requestSha256, submittedAt: sub.at, finding,
    complete, coverageFrom, historicalComplete, matches };
}
