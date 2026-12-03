// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 authenticated draft producer. One team draft, written before it is posted, becomes exactly one metered
// check on the team key, with a stable dispatch ID, the submitter's identity and consent, and an append-only
// reconciliation log. Built on the dogfood harness rendering (renderPlain, dropAttestation); it never chunks.
//
// Contract facts this relies on (OpenAPI 2026-11-01, https://curbi.io/developers/check-api.openapi.json):
//   * POST /v1/check takes {policy, cases:[{id, reply}]} with 1..50 cases; a reply is at most 4,000 characters;
//     unknown top-level fields are refused. The dispatch ID therefore travels as the single case's `id`, and the
//     batch result echoes it (results[0].id).
//   * Managed metered access is `Authorization: Bearer <key>`; USD 1 per 1,000 checked replies.
//   * GET /v1/check-records (same key) lists completed-check metadata for reconciliation. It has no case id, so a
//     record is a candidate by time window, never an automatic match.
import { createHash } from 'node:crypto';
import { renderPlain, dropAttestation, REPLY_CHARS } from './dogfood.mjs';

export const PRODUCER = 'curbi.dogfood.gate2-producer.v1';
export const LOG_ENTRY = 'curbi.dogfood.gate2-dispatch.v1';
export const ROLES = Object.freeze(['Founder', 'CTO', 'CMO', 'CAIO']);
export const CONSENT_TEXT = 'I am submitting this draft myself, before posting it, for one Curbi pre-send check on the team\'s '
  + 'metered key. Its rendered text and the team policy are sent to api.curbi.io, one check is billed to the team key, '
  + 'and a log entry with my GitHub identity, this consent and the result is kept for reconciliation.';
export const CONSENT_SHA256 = sha256(CONSENT_TEXT);
// HTTP statuses the contract documents as a refused request (the reply was not checked). Safe to dispatch again.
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

function author(a) {
  if (!a || typeof a.login !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(a.login))
    throw new DispatchError('identity', 'author.login must be the GitHub login that triggered the run');
  const id = Number(a.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new DispatchError('identity', 'author.id must be the numeric GitHub user id');
  if (!ROLES.includes(a.role)) throw new DispatchError('identity', `author.role must be one of ${ROLES.join(', ')}`);
  return { login: a.login, id, role: a.role };
}

// Stable dispatch ID: the same submitter, role, checked text and policy always give the same ID, across runs and
// producer revisions, so a re-dispatch of the same draft is recognised instead of billed twice.
export function dispatchIdFor({ author: a, reply, policy }) {
  return 'dsp_' + sha256({ v: 1, authorId: a.id, role: a.role, replySha256: sha256(reply), policySha256: sha256(policy) });
}

export function prepare({ draft, policy, author: a, consent, producerRev, at = new Date().toISOString() }) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new DispatchError('policy', 'policy must be an object');
  if (!consent || consent.given !== true || consent.textSha256 !== CONSENT_SHA256)
    throw new DispatchError('consent', 'consent must be given to the current consent text (CONSENT_SHA256)');
  if (typeof producerRev !== 'string' || !/^[a-f0-9]{40}$/.test(producerRev))
    throw new DispatchError('revision', 'producerRev must be the 40-hex curbi-check commit the producer runs from');
  const who = author(a), reply = renderDraft(draft), dispatchId = dispatchIdFor({ author: who, reply, policy });
  return {
    dispatchId, reply, producerRev, author: who,
    consent: { given: true, textSha256: CONSENT_SHA256, at },
    draftSha256: sha256(draft), replySha256: sha256(reply), policySha256: sha256(policy),
    request: { policy, cases: [{ id: dispatchId, reply }] },
  };
}

// ---- reconciliation log: JSONL, append-only. The last entry for an ID decides its state.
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

// delivered | uncertain | refused | resolved_delivered | resolved_not_delivered | dry_run | none
export function stateOf(entries, dispatchId) {
  // dry runs and skipped duplicates are bookkeeping: they never change whether the draft was delivered.
  const mine = entries.filter(e => e.dispatchId === dispatchId && e.state !== 'dry_run' && e.state !== 'duplicate_skipped');
  const last = mine.at(-1);
  if (!last) return 'none';
  if (last.state === 'submitted') return 'uncertain';   // sent with no outcome logged: delivery unknown
  if (last.state === 'resolved') return last.as === 'delivered' ? 'resolved_delivered' : 'resolved_not_delivered';
  return last.state;
}

function entry(sub, state, extra = {}) {
  return { object: LOG_ENTRY, producer: PRODUCER, dispatchId: sub.dispatchId, state, at: new Date().toISOString(),
    author: sub.author, consent: sub.consent, producerRev: sub.producerRev, draftSha256: sub.draftSha256,
    replySha256: sub.replySha256, policySha256: sub.policySha256, ...extra };
}

// Send the one check. Returns {outcome, entries} where entries are the new log lines to append. Never sends when the
// log already shows the draft delivered (duplicate) or its delivery unknown (uncertain: reconcile first).
export async function dispatch(sub, { key, priorLog = [], fetch: f = globalThis.fetch, api = 'https://api.curbi.io',
  dryRun = false, timeoutMs = 20000 } = {}) {
  const state = stateOf(priorLog, sub.dispatchId);
  if (state === 'delivered' || state === 'resolved_delivered')
    return { outcome: 'duplicate', entries: [entry(sub, 'duplicate_skipped', { priorState: state })] };
  if (state === 'uncertain')
    throw new DispatchError('reconcile_first', `${sub.dispatchId} has an uncertain delivery in the log; reconcile it before dispatching again`);
  if (dryRun) return { outcome: 'dry_run', entries: [entry(sub, 'dry_run', { keyPresent: typeof key === 'string' && key.length > 0, priorState: state })] };
  if (typeof key !== 'string' || !key || /\s/.test(key))
    throw new DispatchError('key', 'CURBI_TEAM_DOGFOOD_KEY is missing; without it the check would not be metered, so nothing is sent');
  const submitted = entry(sub, 'submitted', { priorState: state, api });
  const out = [submitted];
  let res, raw;
  try {
    res = await f(`${api.replace(/\/$/, '')}/v1/check`, { method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(sub.request) });
    raw = await res.text();
  } catch (e) {
    out.push(entry(sub, 'uncertain', { reason: `transport: ${e?.name ?? 'Error'}` }));
    return { outcome: 'uncertain', entries: out };
  }
  let body = null; try { body = JSON.parse(raw); } catch { /* handled below */ }
  const responseSha256 = sha256(raw ?? '');
  if (REFUSED.has(res.status)) {
    out.push(entry(sub, 'refused', { httpStatus: res.status, errorType: body?.error?.type ?? null, responseSha256 }));
    return { outcome: 'refused', entries: out };
  }
  const r = body?.results;
  if (res.status !== 200 || body?.object !== 'check.batch' || !Array.isArray(r) || r.length !== 1 || r[0].id !== sub.dispatchId
      || typeof r[0].pass !== 'boolean' || !Array.isArray(r[0].findings)) {
    out.push(entry(sub, 'uncertain', { httpStatus: res.status, reason: 'no verifiable single-case result', responseSha256 }));
    return { outcome: 'uncertain', entries: out };
  }
  out.push(entry(sub, 'delivered', { httpStatus: 200, pass: r[0].pass, findingsCount: r[0].findings.length,
    rules: r[0].findings.map(x => x.rule), recordTrust: r[0].recordTrust ?? null, responseSha256 }));
  return { outcome: 'delivered', result: r[0], entries: out };
}

// The owner's decision on an uncertain dispatch, appended to the log. Evidence is required.
export function resolve(priorLog, { dispatchId, as, by, evidence }) {
  if (stateOf(priorLog, dispatchId) !== 'uncertain') throw new DispatchError('resolve', `${dispatchId} is not uncertain`);
  if (!['delivered', 'not_delivered'].includes(as)) throw new DispatchError('resolve', 'as must be delivered or not_delivered');
  if (typeof by !== 'string' || !by) throw new DispatchError('resolve', 'by must name who resolved it');
  if (typeof evidence !== 'string' || evidence.trim().length < 8) throw new DispatchError('resolve', 'evidence is required');
  const src = priorLog.filter(e => e.dispatchId === dispatchId).at(-1);
  return { object: LOG_ENTRY, producer: PRODUCER, dispatchId, state: 'resolved', as, by, evidence, at: new Date().toISOString(),
    author: src.author, consent: src.consent, producerRev: src.producerRev, draftSha256: src.draftSha256,
    replySha256: src.replySha256, policySha256: src.policySha256 };
}

// Candidate key-scoped check records for an uncertain dispatch: completed within `windowMs` after it was submitted.
// A candidate is evidence for the owner's decision, never an automatic resolution.
export async function reconcileCandidates(priorLog, dispatchId, { key, fetch: f = globalThis.fetch, api = 'https://api.curbi.io',
  windowMs = 10 * 60 * 1000, maxPages = 20 } = {}) {
  const sub = priorLog.filter(e => e.dispatchId === dispatchId && e.state === 'submitted').at(-1);
  if (!sub) throw new DispatchError('reconcile', `${dispatchId} was never submitted`);
  if (typeof key !== 'string' || !key) throw new DispatchError('key', 'reconciliation reads /v1/check-records with the team key');
  const from = Date.parse(sub.at), to = from + windowMs, candidates = [];
  let cursor = null, pages = 0, complete = false;
  do {
    const res = await f(`${api.replace(/\/$/, '')}/v1/check-records${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
      { headers: { accept: 'application/json', authorization: `Bearer ${key}` } });
    const body = await res.json().catch(() => null);
    if (res.status !== 200 || body?.object !== 'curbi.key.check-records' || !Array.isArray(body.records))
      throw new DispatchError('reconcile', `check-records read failed: HTTP ${res.status}`);
    for (const r of body.records) { const t = Date.parse(r.completedAt); if (t >= from && t <= to) candidates.push(r); }
    cursor = body.nextCursor; pages++; complete = cursor === null;
  } while (cursor && pages < maxPages);
  return { dispatchId, submittedAt: sub.at, windowMs, complete, candidates };
}
