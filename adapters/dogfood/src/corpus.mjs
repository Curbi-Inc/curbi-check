// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 paid corpus runner. Replays curbi.regression suites (the attack files and policy-template examples) through
// the live metered API on the team key: one policy-matched batch (at most 50 cases, at most 64 KiB) per paid request,
// each with a stable, request-bound Idempotency-Key, an intent recorded and persisted before the POST, and the same
// hold-until-reconciled rule as the draft producer. Every log entry says `source: corpus-replay`: these are replays of
// test fixtures paid by the team, not customer usage and not team drafts.
//
// Suite format and batching follow Curbi-Inc/curbi-check-action v1.0.0 (index.mjs load/run): the same files are
// read, the same cases validated, and each request body is built the same way, so the paid run sends the batches the
// anonymous replay sent, now authenticated and idempotent.
import { readFileSync, lstatSync, readdirSync } from 'node:fs';
import { join, relative, resolve as resolvePath, sep } from 'node:path';
import { sha256, keyScope, KEY_RE, REFUSED, LOG_ENTRY, stateOf, DispatchError } from './producer.mjs';

export const RUNNER = 'curbi.dogfood.gate2-corpus-runner.v1';
export const BATCH_CASES = 50, REQUEST_BYTES = 65536;
const LIMITS = { fileBytes: 1048576, files: 256, depth: 16, cases: 10000, findings: 2048 };
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => typeof v === 'string' && v.length <= max;
const bytes = s => Buffer.byteLength(s, 'utf8');

function jsonFiles(root, dir, depth = 0, out = []) {
  if (depth > LIMITS.depth) throw new DispatchError('corpus', 'corpus directory depth limit exceeded');
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) throw new DispatchError('corpus', 'corpus symlinks are not allowed');
  if (st.isFile()) { if (dir.endsWith('.json')) out.push(dir); return out; }
  if (!st.isDirectory()) throw new DispatchError('corpus', 'corpus paths must hold regular files');
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name), s = lstatSync(p);
    if (s.isSymbolicLink()) throw new DispatchError('corpus', 'corpus symlinks are not allowed');
    if (s.isDirectory() || (s.isFile() && name.endsWith('.json'))) jsonFiles(root, p, depth + 1, out);
  }
  if (out.length > LIMITS.files) throw new DispatchError('corpus', 'corpus file limit exceeded');
  return out;
}

// curbi.regression suites, validated exactly as curbi-check-action v1.0.0 load() does. Other JSON files are skipped.
export function loadSuite(file) {
  const raw = readFileSync(file);
  if (raw.length > LIMITS.fileBytes) throw new DispatchError('corpus', `${file}: file size limit exceeded`);
  let suite; try { suite = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { throw new DispatchError('corpus', `${file}: not JSON`); }
  if (suite?.regression?.object === 'curbi.regression') suite = suite.regression;
  if (suite?.object !== 'curbi.regression') return null;
  if (!plain(suite.policy) || !Array.isArray(suite.cases) || !suite.cases.length || suite.cases.length > LIMITS.cases)
    throw new DispatchError('corpus', `${file}: curbi.regression needs a policy and bounded cases`);
  if (suite.version !== undefined && (!text(suite.version, 40) || !suite.version.length)) throw new DispatchError('corpus', `${file}: invalid version`);
  const ids = new Set();
  suite.cases.forEach((c, i) => {
    if (!plain(c) || Object.keys(c).some(k => !['id', 'reply', 'record', 'expectedPass', 'expectedRules'].includes(k)) || !text(c.reply, 4000)
        || typeof c.expectedPass !== 'boolean' || !Array.isArray(c.expectedRules) || c.expectedRules.length > LIMITS.findings
        || c.expectedRules.some(r => !text(r, 200) || !r.length) || new Set(c.expectedRules).size !== c.expectedRules.length
        || (c.record !== undefined && !plain(c.record)))
      throw new DispatchError('corpus', `${file}: case ${i} needs reply, expectedPass and expectedRules with valid types and limits`);
    if (c.id !== undefined && (!text(c.id, 60) || !c.id.length)) throw new DispatchError('corpus', `${file}: case id must be 1-60 characters`);
    const id = c.id ?? String(i);
    if (ids.has(id)) throw new DispatchError('corpus', `${file}: duplicate case id ${id}`);
    ids.add(id);
    if (c.expectedPass !== (c.expectedRules.length === 0)) throw new DispatchError('corpus', `${file}: expectedPass and expectedRules disagree`);
  });
  return suite;
}

// The request body, byte for byte as curbi-check-action builds it: version (if any), policy, cases {id, reply, record?}.
const payload = (suite, cases) => JSON.stringify({ ...(suite.version ? { version: suite.version } : {}), policy: suite.policy,
  cases: cases.map(({ id, reply, record }) => ({ id, reply, ...(record !== undefined ? { record } : {}) })) });

// Request-bound dispatch ID: it is derived from the exact bytes sent, so the same batch is always the same
// Idempotency-Key (a retry replays the reservation instead of billing again) and any change to a batch is a new key.
export const batchDispatchId = requestSha256 => 'dsp_' + sha256({ v: 'corpus-1', requestSha256 }).slice(0, 56);

// Every batch of every suite under `paths` (relative to `root`), in a deterministic order.
export function planBatches(root, paths) {
  const base = resolvePath(root), batches = [], seen = new Map();
  let total = 0;
  for (const p of paths) {
    const abs = resolvePath(base, p), rel = relative(base, abs);
    if (rel.startsWith('..') || rel.startsWith(sep)) throw new DispatchError('corpus', `${p} is outside the corpus root`);
    for (const file of jsonFiles(base, abs)) {
      const suite = loadSuite(file);
      if (!suite) continue;
      const fileRel = relative(base, file), suiteSha256 = sha256(readFileSync(file, 'utf8'));
      let batch = [], batchIndex = 0;
      const flush = () => {
        if (!batch.length) return;
        const body = payload(suite, batch), requestSha256 = sha256(body), dispatchId = batchDispatchId(requestSha256);
        if (seen.has(dispatchId)) throw new DispatchError('corpus', `${fileRel} batch ${batchIndex} is byte-identical to ${seen.get(dispatchId)}; it would bill once, not twice`);
        seen.set(dispatchId, `${fileRel} batch ${batchIndex}`);
        batches.push({ index: batches.length, file: fileRel, batchIndex, suiteSha256, caseIds: batch.map(c => c.id),
          expected: batch.map(c => ({ id: c.id, pass: c.expectedPass, rules: [...c.expectedRules].sort() })),
          count: batch.length, body, requestSha256, dispatchId, operationId: 'op_' + sha256(`${dispatchId}:${requestSha256}`) });
        total += batch.length; batch = []; batchIndex++;
      };
      for (const [i, original] of suite.cases.entries()) {
        const c = { ...original, id: original.id ?? String(i) };
        if (bytes(payload(suite, [c])) > REQUEST_BYTES) throw new DispatchError('corpus', `${fileRel} case ${c.id} alone exceeds the 64 KiB request limit`);
        if (batch.length === BATCH_CASES || bytes(payload(suite, [...batch, c])) > REQUEST_BYTES) flush();
        batch.push(c);
      }
      flush();
    }
  }
  if (!batches.length) throw new DispatchError('corpus', 'no curbi.regression suites found');
  return { batches, total };
}

function entry(batch, state, ctx, extra = {}) {
  return { object: LOG_ENTRY, producer: RUNNER, kind: 'corpus-batch', source: 'corpus-replay', dispatchId: batch.dispatchId, state,
    at: new Date().toISOString(), dispatcher: ctx.dispatcher, runnerRev: ctx.runnerRev, corpusRev: ctx.corpusRev,
    corpus: { file: batch.file, batchIndex: batch.batchIndex, suiteSha256: batch.suiteSha256, count: batch.count, caseIds: batch.caseIds },
    requestSha256: batch.requestSha256, operationId: batch.operationId, ...extra };
}
function context({ dispatcher, runnerRev, corpusRev }) {
  if (!dispatcher || typeof dispatcher.login !== 'string' || !dispatcher.login || !(Number.isSafeInteger(dispatcher.id) && dispatcher.id > 0))
    throw new DispatchError('identity', 'dispatcher must be the GitHub login and numeric id that triggered the run');
  for (const [n, v] of [['runnerRev', runnerRev], ['corpusRev', corpusRev]])
    if (typeof v !== 'string' || !/^[a-f0-9]{40}$/.test(v)) throw new DispatchError('revision', `${n} must be a 40-hex commit`);
  return { dispatcher: { login: dispatcher.login, id: dispatcher.id }, runnerRev, corpusRev };
}

// Before any request: delivered -> skip; uncertain -> hold (reconcile first, exactly as for drafts); else record
// the intent bound to the key's billing scope. The caller persists it durably before calling sendBatch().
export function recordBatchIntent(batch, priorLog, { attempt, key, ...ctx }) {
  if (typeof key !== 'string' || !KEY_RE.test(key))
    throw new DispatchError('key', 'CURBI_TEAM_DOGFOOD_KEY is missing or not a Curbi API key; without it nothing would be metered, so nothing is recorded or sent');
  if (typeof attempt !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(attempt)) throw new DispatchError('attempt', 'attempt must identify this run');
  const c = context(ctx), state = stateOf(priorLog, batch.dispatchId);
  if (state === 'delivered' || state === 'resolved_delivered') return { next: 'skip', entries: [entry(batch, 'duplicate_skipped', c, { attempt, priorState: state })] };
  if (state === 'uncertain') throw new DispatchError('reconcile_first', `${batch.dispatchId} (${batch.file} batch ${batch.batchIndex}) has a submission with no confirmed outcome; it stays held until reconciled`);
  return { next: 'send', entries: [entry(batch, 'submitted', c, { attempt, priorState: state, idempotencyKey: batch.dispatchId, keyScope: keyScope(key) })] };
}

// One paid request for one batch. Requires this attempt's persisted intent as the log's last word on the ID.
export async function sendBatch(batch, log, { attempt, key, fetch: f = globalThis.fetch, api = 'https://api.curbi.io', timeoutMs = 20000, ...ctx }) {
  const c = context(ctx);
  if (stateOf(log, batch.dispatchId, attempt) !== 'intent') throw new DispatchError('intent_not_persisted', `no persisted intent for ${batch.dispatchId} attempt ${attempt}; nothing is sent`);
  const intent = log.filter(e => e.dispatchId === batch.dispatchId && e.state === 'submitted').at(-1);
  if (intent.requestSha256 !== sha256(batch.body)) throw new DispatchError('intent_mismatch', 'the batch differs from the recorded intent; nothing is sent');
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new DispatchError('key', 'CURBI_TEAM_DOGFOOD_KEY is missing or not a Curbi API key');
  if (intent.keyScope !== keyScope(key)) throw new DispatchError('scope_mismatch', 'the key differs from the billing scope the intent recorded; nothing is sent');
  let res, raw;
  try {
    res = await f(`${api.replace(/\/$/, '')}/v1/check`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'curbi-gate2-corpus-runner/1',
        authorization: `Bearer ${key}`, 'idempotency-key': batch.dispatchId }, body: batch.body });
    raw = await res.text();
  } catch (e) { return { outcome: 'uncertain', entries: [entry(batch, 'uncertain', c, { attempt, reason: `transport: ${e?.name ?? 'Error'}` })] }; }
  let body = null; try { body = JSON.parse(raw); } catch { /* below */ }
  const responseSha256 = sha256(raw ?? '');
  if (REFUSED.has(res.status))
    return { outcome: 'refused', entries: [entry(batch, 'refused', c, { attempt, httpStatus: res.status, errorType: body?.error?.type ?? null, responseSha256 })] };
  const rows = body?.results, want = new Set(batch.caseIds), got = new Map();
  const valid = res.status === 200 && body?.object === 'check.batch' && Array.isArray(rows) && rows.length === batch.count
    && rows.every(r => plain(r) && want.has(r.id) && !got.has(r.id) && typeof r.pass === 'boolean' && Array.isArray(r.findings)
      && r.pass === (r.findings.length === 0) && got.set(r.id, r));
  if (!valid) return { outcome: 'uncertain', entries: [entry(batch, 'uncertain', c, { attempt, httpStatus: res.status, errorType: body?.error?.type ?? null,
    reason: 'no verifiable result for every case in the batch', responseSha256 })] };
  // Verdict drift against the suite's expectations is reported, never used to decide billing or retries.
  const changed = batch.expected.filter(x => { const r = got.get(x.id), rules = [...new Set(r.findings.map(f => f.rule))].sort();
    return r.pass !== x.pass || JSON.stringify(rules) !== JSON.stringify(x.rules); }).map(x => x.id);
  return { outcome: 'delivered', results: got, entries: [entry(batch, 'delivered', c, { attempt, httpStatus: 200, checked: batch.count,
    passed: rows.filter(r => r.pass).length, changed, recordTrust: body.recordTrust ?? null, responseSha256 })] };
}

// Both steps for one batch with the caller's durable persist() between them, as the workflow runs them.
export async function dispatchBatch(batch, { priorLog = [], persist = async () => {}, ...opts }) {
  const first = recordBatchIntent(batch, priorLog, opts);
  const log = [...priorLog, ...first.entries];
  await persist(log);
  if (first.next !== 'send') return { outcome: 'duplicate', entries: first.entries, log };
  const second = await sendBatch(batch, log, opts);
  const final = [...log, ...second.entries];
  await persist(final);
  return { ...second, entries: [...first.entries, ...second.entries], log: final };
}
