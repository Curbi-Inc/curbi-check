// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 authenticated draft producer. Offline: the Check API is a fake that follows the production paid path
// (curbi-platform 3a24842: billing.mjs gate, billing-authority.mjs reservations and records, check-api.js case ids).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { prepare, recordIntent, send, dispatch, parseLog, formatLog, stateOf, resolve, reconcile, dispatchIdFor, renderDraft, keyScope,
  CONSENT_TEXT, CONSENT_SHA256, ROLES, LOG_ENTRY, CASE_ID_MAX, OPERATION_STATE, DispatchError, sha256 } from '../src/producer.mjs';
import { createRequire } from 'node:module';
const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');

const policy = JSON.parse(readFileSync(new URL('../team-policy.json', import.meta.url), 'utf8'));
const REV = '69e9c8e9faaf620329f24aa468d4b29700d77447';
const AUTHOR = { login: 'BuildOnThis', id: 208882959, role: 'CAIO' };
const OWNER = 208882959;
const CONSENT = { given: true, textSha256: CONSENT_SHA256 };
const DRAFT = '**CAIO:** I merged #12.\n\n```json\n{"deployed": true}\n```\n\nUnsigned Curbi check: forbidden phrases were "production ready".';
const KEY = 'ck_live_' + 'k'.repeat(43), ROTATED = 'ck_live_' + 'r'.repeat(43);   // built at runtime: not secrets
const sub = (over = {}) => prepare({ draft: DRAFT, policy, author: AUTHOR, consent: CONSENT, producerRev: REV, ...over });
const hex = s => createHash('sha256').update(s).digest('hex');

// A fake API that follows the production paid path (billing.mjs gate, billing-authority.mjs reservations): the key
// format and Idempotency-Key are checked before any reservation; a reservation is scoped to the key's hash and bound to
// sha256(raw body) (same scope + body replays unless expired/cancelled, a different body is 409); it is `reserved` for
// 5 minutes and becomes `outbox` on completion, which bills once and writes a check record; a revoked key is 401;
// case ids are cut to 60 characters. Optionally it serves the PROPOSED operation-state read for any scope of the same
// billing customer. `completions()` counts billable completions across all scopes.
function fakeApi({ status, body, throwWith, keys = [KEY], opState = false, loseResponse = 0, dieBeforeComplete = 0 } = {}) {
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
const run = (s, opts = {}) => dispatch(s, { attempt: opts.attempt ?? 'run.1', key: KEY, ...opts });

// ---- Bug 1: Idempotency-Key on every check
test('every check sends the team key and Idempotency-Key = the dispatch ID', async () => {
  const s = sub(), api = fakeApi();
  const { outcome } = await run(s, { fetch: api });
  assert.equal(outcome, 'delivered');
  assert.equal(api.calls.length, 1);
  const h = api.calls[0].init.headers;
  assert.equal(h.authorization, `Bearer ${KEY}`);
  assert.equal(h['idempotency-key'], s.dispatchId);
  assert.equal(api.calls[0].url, 'https://api.curbi.io/v1/check');
});

test('a retried request with the same key bills once; the retry sends identical bytes', async () => {
  const s = sub(), api = fakeApi();
  await send(s, [...recordIntent(s, [], { attempt: 'a', key: KEY }).entries], { attempt: 'a', key: KEY, fetch: api });
  await send(s, [...recordIntent(s, [], { attempt: 'b', key: KEY }).entries], { attempt: 'b', key: KEY, fetch: api });
  assert.equal(api.calls[0].init.body, api.calls[1].init.body);
  assert.equal(api.billed(), 1);
});

test('without a well-formed key nothing is recorded or sent: an unmetered check would not count', async () => {
  for (const key of [undefined, '', 'ck_live_short', `${KEY} `, 'sk_live_' + 'k'.repeat(43)]) {
    const api = fakeApi();
    await assert.rejects(run(sub(), { key, fetch: api }), e => e.code === 'key', String(key));
    assert.equal(api.calls.length, 0);
  }
});

// ---- Bug 2: a dispatch ID that survives the 60-character case id round trip
test('the dispatch ID is exactly 60 characters and comes back from the checker unchanged', async () => {
  const s = sub();
  assert.match(s.dispatchId, /^dsp_[a-f0-9]{56}$/);
  assert.equal(s.dispatchId.length, CASE_ID_MAX);
  const api = fakeApi();                          // cuts case ids at 60 like the production checker
  const { outcome, result } = await run(s, { fetch: api });
  assert.equal(outcome, 'delivered'); assert.equal(result.id, s.dispatchId);
  assert.deepEqual(JSON.parse(api.calls[0].init.body).cases, [{ id: s.dispatchId, reply: s.reply }]);
});

test('a truncated echo is never taken as delivered', async () => {
  const s = sub();
  const echo = { object: 'check.batch', results: [{ id: s.dispatchId.slice(0, 59), pass: true, findings: [] }] };
  const { outcome } = await run(s, { fetch: fakeApi({ status: 200, body: echo }) });
  assert.equal(outcome, 'uncertain');
});

test('the dispatch ID is stable for the same author, role, text and policy, and differs otherwise', () => {
  const a = sub().dispatchId;
  assert.equal(sub({ at: '2030-01-01T00:00:00Z' }).dispatchId, a);
  assert.equal(sub({ producerRev: 'a'.repeat(40) }).dispatchId, a);
  assert.equal(sub({ draft: DRAFT.replace('**CAIO:**', 'CAIO:') }).dispatchId, a);
  assert.notEqual(sub({ draft: DRAFT.replace('#12', '#13') }).dispatchId, a);
  assert.notEqual(sub({ author: { ...AUTHOR, id: 1 } }).dispatchId, a);
  assert.notEqual(sub({ author: { ...AUTHOR, role: 'CTO' } }).dispatchId, a);
  assert.notEqual(sub({ policy: { ...policy, unknownAmounts: 'flag' } }).dispatchId, a);
  assert.equal(dispatchIdFor({ author: AUTHOR, reply: renderDraft(DRAFT), policy }), a);
});

// ---- Bug 3: the dispatch is recorded before the request
test('the intent is persisted before the request; if persisting fails, nothing is sent', async () => {
  const s = sub(), api = fakeApi(), seen = [];
  const persist = async log => { seen.push({ states: log.map(e => e.state), callsSoFar: api.calls.length }); };
  await run(s, { fetch: api, persist });
  assert.deepEqual(seen[0], { states: ['submitted'], callsSoFar: 0 });
  assert.deepEqual(seen[1].states, ['submitted', 'delivered']);
  assert.equal(seen[0].states[0], 'submitted');
  const api2 = fakeApi();
  await assert.rejects(run(sub({ draft: 'I deployed it.' }), { fetch: api2, persist: async () => { throw new Error('upload failed'); } }), /upload failed/);
  assert.equal(api2.calls.length, 0);
});

test('send refuses without this attempt\'s persisted intent, or with a different request', async () => {
  const s = sub(), api = fakeApi();
  await assert.rejects(send(s, [], { attempt: 'a', key: KEY, fetch: api }), e => e.code === 'intent_not_persisted');
  const other = recordIntent(s, [], { attempt: 'other', key: KEY }).entries;
  await assert.rejects(send(s, other, { attempt: 'a', key: KEY, fetch: api }), e => e.code === 'intent_not_persisted');
  const mine = recordIntent(s, [], { attempt: 'a', key: KEY }).entries;
  await assert.rejects(send({ ...s, body: s.body.replace('#12', '#13') }, mine, { attempt: 'a', key: KEY, fetch: api }), e => e.code === 'intent_mismatch');
  assert.equal(api.calls.length, 0);
});

test('an interrupted run (intent recorded, no outcome) blocks every later attempt, even under a rotated key', async () => {
  const s = sub(), api = fakeApi();
  const cut = recordIntent(s, [], { attempt: 'run.1', key: KEY }).entries;          // runner lost after this
  assert.equal(stateOf(cut, s.dispatchId), 'uncertain');
  for (const key of [KEY, ROTATED])
    await assert.rejects(run(s, { priorLog: cut, attempt: 'run.2', key, fetch: api }), e => e.code === 'reconcile_first');
  assert.equal(api.calls.length, 0);
});

test('billed but the response was lost: uncertain, then exact reconciliation finds the billed record', async () => {
  const s = sub(), api = fakeApi({ loseResponse: 1 });
  const first = await run(s, { fetch: api });
  assert.equal(first.outcome, 'uncertain'); assert.equal(api.billed(), 1);
  await assert.rejects(run(s, { priorLog: first.log, attempt: 'run.2', fetch: api }), e => e.code === 'reconcile_first');
  const rec = await reconcile(first.log, s.dispatchId, { key: KEY, fetch: api });
  assert.equal(rec.finding, 'delivered');
  const m = rec.checkRecords.matches;
  assert.equal(m.length, 1); assert.equal(m[0].operationId, s.operationId); assert.equal(m[0].requestDigest, s.requestSha256);
  assert.throws(() => resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: rec }), e => e.code === 'unproven');
  const resolved = [...first.log, resolve(first.log, { dispatchId: s.dispatchId, as: 'delivered', ownerId: OWNER, by: AUTHOR, evidence: `check-record ${m[0].id}` })];
  const again = await run(s, { priorLog: resolved, attempt: 'run.3', fetch: api });
  assert.equal(again.outcome, 'duplicate'); assert.equal(api.billed(), 1);
});

test('lost before reaching the API: an empty same-key listing alone does not release a resend', async () => {
  const s = sub(), api = fakeApi({ throwWith: new TypeError('fetch failed') });
  const first = await run(s, { fetch: api });
  assert.equal(first.outcome, 'uncertain');
  const ok = fakeApi();                                                     // no operation-state read (today's API)
  const rec = await reconcile(first.log, s.dispatchId, { key: KEY, fetch: ok });
  assert.equal(rec.finding, 'unproven'); assert.equal(rec.checkRecords.matches.length, 0);
  assert.throws(() => resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: rec }), e => e.code === 'unproven');
  assert.throws(() => resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, evidence: 'I checked, it never arrived' }), e => e.code === 'unproven');
  await assert.rejects(run(s, { priorLog: first.log, attempt: 'run.2', fetch: ok }), e => e.code === 'reconcile_first');
  assert.equal(ok.posts(), 0);
});

test('reconciliation never matches another request, and a failed read is an error', async () => {
  const api = fakeApi();
  await run(sub({ draft: 'I deployed the fix.' }), { fetch: api });                      // a different billed check
  const s = sub(), cut = recordIntent(s, [], { attempt: 'x', key: KEY }).entries;
  const r = await reconcile(cut, s.dispatchId, { key: KEY, fetch: api });
  assert.equal(r.finding, 'unproven'); assert.equal(r.checkRecords.matches.length, 0);
  const unreadable = await reconcile(cut, s.dispatchId, { key: KEY, fetch: fakeApi({ status: 401 }) });
  assert.equal(unreadable.finding, 'unproven'); assert.equal(unreadable.checkRecords.read, false);
  await assert.rejects(reconcile(cut, s.dispatchId, { key: '', fetch: api }), e => e.code === 'key');
});

// ---- owner-only resolution
test('only the configured owner acting as CAIO can resolve, with evidence', () => {
  const s = sub(), cut = recordIntent(s, [], { attempt: 'x', key: KEY }).entries;
  const ok = { dispatchId: s.dispatchId, as: 'delivered', ownerId: OWNER, by: AUTHOR, evidence: 'check-record cr_123 matches' };
  assert.equal(resolve(cut, ok).state, 'resolved');
  assert.throws(() => resolve(cut, { ...ok, by: { ...AUTHOR, id: 1 } }), e => e.code === 'owner');
  assert.throws(() => resolve(cut, { ...ok, by: { ...AUTHOR, role: 'CTO' } }), e => e.code === 'owner');
  assert.throws(() => resolve(cut, { ...ok, ownerId: NaN }), e => e.code === 'owner');
  assert.throws(() => resolve(cut, { ...ok, evidence: 'short' }), e => e.code === 'resolve');
  assert.throws(() => resolve(cut, { ...ok, as: 'maybe' }), e => e.code === 'resolve');
  assert.throws(() => resolve(cut, { ...ok, as: 'not_delivered' }), e => e.code === 'unproven');   // no reconciliation
  const done = [...cut, resolve(cut, ok)];
  assert.throws(() => resolve(done, ok), e => e.code === 'resolve');                       // no longer uncertain
});

// ---- one check per draft, consent and identity, log behaviour
test('one draft is one case; a draft over 4,000 rendered characters is refused, never split', () => {
  const s = sub();
  assert.deepEqual(Object.keys(JSON.parse(s.body)).sort(), ['cases', 'policy']);
  assert.equal(JSON.parse(s.body).cases.length, 1);
  assert.throws(() => sub({ draft: 'We reviewed the release notes today. '.repeat(120) }), e => e.code === 'draft_too_long');
  assert.equal(sub({ draft: 'I reviewed it.\n\n```\n' + 'x'.repeat(9000) + '\n```' }).reply, 'I reviewed it.');
});

test('consent to the current text and a full GitHub identity are required', () => {
  for (const consent of [undefined, { given: false, textSha256: CONSENT_SHA256 }, { given: true }, { given: true, textSha256: '0'.repeat(64) }])
    assert.throws(() => sub({ consent }), e => e.code === 'consent');
  for (const author of [undefined, { ...AUTHOR, login: '' }, { ...AUTHOR, login: 'a b' }, { ...AUTHOR, id: 0 }, { ...AUTHOR, role: 'Intern' }])
    assert.throws(() => sub({ author }), e => e.code === 'identity');
  for (const producerRev of [undefined, 'main', REV.slice(0, 7)]) assert.throws(() => sub({ producerRev }), e => e.code === 'revision');
  assert.deepEqual(ROLES, ['Founder', 'CTO', 'CMO', 'CAIO']);
});

test('every log entry carries the dispatch ID, operation, submitter and consent, never the key', async () => {
  const s = sub(), { log } = await run(s, { fetch: fakeApi() });
  for (const e of log) {
    assert.equal(e.object, LOG_ENTRY); assert.equal(e.dispatchId, s.dispatchId);
    assert.deepEqual(e.author, AUTHOR); assert.equal(e.consent.textSha256, CONSENT_SHA256);
    assert.equal(e.operationId, s.operationId); assert.equal(e.requestSha256, s.requestSha256);
    assert.ok(!JSON.stringify(e).includes(KEY));
  }
  assert.equal(log[0].idempotencyKey, s.dispatchId); assert.equal(log[0].caseId, s.dispatchId);
});

test('the dispatch form shows exactly the consent text the code records', () => {
  const caller = readFileSync(new URL('../workflow/caller.yml', import.meta.url), 'utf8');
  assert.equal(caller.match(/consent:\n\s+description: "([^"]+)"/)[1], CONSENT_TEXT);
});

test('a delivered draft is never sent again, under the same or a rotated key; skips are logged', async () => {
  const s = sub(), api = fakeApi();
  const { log } = await run(s, { fetch: api });
  const second = await run(s, { priorLog: log, attempt: 'run.2', key: ROTATED, fetch: api });
  assert.equal(second.outcome, 'duplicate');
  const third = await run(s, { priorLog: second.log, attempt: 'run.3', fetch: api });
  assert.equal(third.outcome, 'duplicate');
  assert.equal(api.calls.length, 1);
});

test('documented refusals are not checked and may be sent again; 409 and 5xx are uncertain', async () => {
  for (const status of [400, 401, 403, 413, 415, 429]) {
    const s = sub(), first = await run(s, { fetch: fakeApi({ status }) });
    assert.equal(first.outcome, 'refused');
    assert.equal((await run(s, { priorLog: first.log, attempt: 'run.2', fetch: fakeApi() })).outcome, 'delivered', String(status));
  }
  for (const status of [409, 500, 502, 503]) assert.equal((await run(sub(), { fetch: fakeApi({ status }) })).outcome, 'uncertain', String(status));
});

test('a dry run sends nothing and does not count', async () => {
  const s = sub(), api = fakeApi();
  const dry = await dispatch(s, { attempt: 'd', dryRun: true, fetch: api });
  assert.equal(dry.outcome, 'dry_run'); assert.equal(api.calls.length, 0);
  assert.equal((await run(s, { priorLog: dry.log, fetch: api })).outcome, 'delivered');
});

test('the log refuses lines that are not producer entries', () => {
  assert.throws(() => parseLog('{"a":1}\n'), e => e.code === 'log');
  assert.throws(() => parseLog('nope\n'), e => e.code === 'log');
  assert.deepEqual(parseLog('\n\n'), []);
});

// ---- CLI: what the workflow runs
test('CLI: intent is on disk before send; interrupted intent blocks; owner-only resolve', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate2-')), draft = join(dir, 'd.md'), L = n => join(dir, `${n}.jsonl`);
  writeFileSync(draft, DRAFT);
  const cli = new URL('../producer.mjs', import.meta.url).pathname;
  const env = { ...process.env, CURBI_TEAM_DOGFOOD_KEY: KEY, CURBI_API: 'http://127.0.0.1:9' };
  const a = ['--draft', draft, '--role', 'CAIO', '--author-login', AUTHOR.login, '--author-id', String(AUTHOR.id), '--consent', 'given', '--producer-rev', REV];
  const id = execFileSync('node', [cli, 'id', '--draft', draft, '--role', 'CAIO', '--author-id', String(AUTHOR.id)], { encoding: 'utf8' }).trim();
  assert.equal(id, sub().dispatchId);
  let r = spawnSync('node', [cli, 'intent', ...a, '--attempt', 'r.1', '--log-out', L(1)], { encoding: 'utf8', env: { ...env, CURBI_TEAM_DOGFOOD_KEY: '' } });
  assert.equal(r.status, 2); assert.match(r.stderr, /^key:/);                                   // no key: nothing recorded
  r = spawnSync('node', [cli, 'intent', ...a, '--attempt', 'r.1', '--log-out', L(1)], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /next=send/);
  assert.deepEqual(parseLog(readFileSync(L(1), 'utf8')).map(e => e.state), ['submitted']);   // recorded, nothing sent yet
  r = spawnSync('node', [cli, 'intent', ...a, '--attempt', 'r.2', '--log-in', L(1), '--log-out', L(2)], { encoding: 'utf8', env });
  assert.equal(r.status, 2); assert.match(r.stderr, /^reconcile_first:/);                       // interrupted run blocks
  r = spawnSync('node', [cli, 'send', ...a, '--attempt', 'r.1', '--log-in', L(1), '--log-out', L(1)], { encoding: 'utf8', env });
  assert.equal(r.status, 4, r.stderr);                                                          // unreachable API: uncertain
  assert.deepEqual(parseLog(readFileSync(L(1), 'utf8')).map(e => e.state), ['submitted', 'uncertain']);
  assert.ok(!readFileSync(L(1), 'utf8').includes(KEY) && !r.stdout.includes(KEY));
  const res = as => ['resolve', '--dispatch-id', id, '--as', as, '--evidence', 'connection refused before send', '--log-in', L(1), '--log-out', L(3), '--owner-id', String(OWNER)];
  r = spawnSync('node', [cli, ...res('delivered'), '--by-login', 'someone', '--by-id', '5', '--role', 'CAIO'], { encoding: 'utf8' });
  assert.equal(r.status, 2); assert.match(r.stderr, /^owner:/);
  // not_delivered with free text and an unreadable billing side: refused, the draft stays blocked.
  r = spawnSync('node', [cli, ...res('not_delivered'), '--by-login', AUTHOR.login, '--by-id', String(OWNER), '--role', 'CAIO'], { encoding: 'utf8', env });
  assert.equal(r.status, 2); assert.match(r.stderr, /^unproven:/);
  r = spawnSync('node', [cli, ...res('delivered'), '--by-login', AUTHOR.login, '--by-id', String(OWNER), '--role', 'CAIO'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(stateOf(parseLog(readFileSync(L(3), 'utf8')), id), 'resolved_delivered');
});

// ---- key rotation: evidence must come from the ORIGINAL key's billing scope
test('the intent records the original billing scope, a non-secret identifier, and send is bound to it', async () => {
  const s = sub(), { entries } = recordIntent(s, [], { attempt: 'a', key: KEY });
  assert.equal(entries[0].keyScope, keyScope(KEY));
  assert.match(entries[0].keyScope, /^ks_[a-f0-9]{40}$/);
  assert.notEqual(keyScope(KEY), keyScope(ROTATED));
  assert.ok(!JSON.stringify(entries).includes(KEY) && !JSON.stringify(entries).includes(hex(KEY)), 'neither the key nor its hash is logged');
  const api = fakeApi({ keys: [KEY, ROTATED] });
  await assert.rejects(send(s, entries, { attempt: 'a', key: ROTATED, fetch: api }), e => e.code === 'scope_mismatch');
  assert.equal(api.posts(), 0);
});

// Required regression 1 (CTO 7386253479): original key completes, response lost, key rotates, new-key listing is
// empty, the owner attempts not_delivered. No second POST and one billable completion, including when the original
// scope cannot be read. Runs the real reconcile -> resolve -> resend path.
for (const opState of [false, true]) {
  test(`regression 1: lost response after rotation blocks the resend (original scope ${opState ? 'readable: shows delivered' : 'unreadable'})`, async () => {
    const s = sub(), api = fakeApi({ loseResponse: 1, opState });
    const first = await run(s, { fetch: api });                       // billed under KEY, response lost
    assert.equal(first.outcome, 'uncertain'); assert.equal(api.completions(), 1);
    api.rotate(KEY, ROTATED); api.advance(10 * 60 * 1000);            // rotation, and past the reservation TTL
    const rec = await reconcile(first.log, s.dispatchId, { key: ROTATED, fetch: api, now: api.now() });
    assert.equal(rec.originalScope, keyScope(KEY)); assert.equal(rec.currentScope, keyScope(ROTATED));
    assert.equal(rec.checkRecords.read, false);                       // the rotated key never stands in for the old scope
    assert.equal(rec.finding, opState ? 'delivered' : 'unproven');
    if (opState) assert.equal(rec.operationState.state, 'outbox');
    assert.throws(() => resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: rec }), e => e.code === 'unproven');
    assert.throws(() => resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, evidence: 'new-key check-records empty' }), e => e.code === 'unproven');
    // A forged "verified" reconciliation for another scope is refused too.
    const forged = { ...rec, finding: 'not_delivered_verified', operationState: { state: 'expired' }, originalScope: keyScope(ROTATED) };
    assert.throws(() => resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: forged }), e => e.code === 'unproven');
    const postsBefore = api.posts();
    await assert.rejects(run(s, { priorLog: first.log, attempt: 'run.2', key: ROTATED, fetch: api }), e => e.code === 'reconcile_first');
    assert.equal(api.posts(), postsBefore, 'no second POST');
    assert.equal(api.completions(), 1, 'one billable completion');
  });
}

test('regression 1b: a legacy intent without a billing scope can never be released', async () => {
  const s = sub(), api = fakeApi({ opState: true, dieBeforeComplete: 1 });
  const first = await run(s, { fetch: api });
  const legacy = first.log.map(({ keyScope: _, ...e }) => e);
  const rec = await reconcile(legacy, s.dispatchId, { key: KEY, fetch: api, now: api.now() + 600000 });
  assert.equal(rec.finding, 'unproven');
  assert.throws(() => resolve(legacy, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: rec }), e => e.code === 'unproven');
});

test('an in-flight original reservation blocks; once it has expired unfinished it is terminal non-delivery', async () => {
  const s = sub(), api = fakeApi({ opState: true, dieBeforeComplete: 1 });
  const first = await run(s, { fetch: api });
  assert.equal(first.outcome, 'uncertain'); assert.equal(api.completions(), 0);
  const early = await reconcile(first.log, s.dispatchId, { key: KEY, fetch: api, now: api.now() });
  assert.equal(early.finding, 'in_flight');
  assert.throws(() => resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: early }), e => e.code === 'unproven');
});

// Required regression 2: original-scope evidence proves terminal non-delivery of the exact attempt. One resend is
// allowed with the same dispatch ID and body, exactly one completion overall, and a second resend is blocked.
for (const how of ['expired', 'never_reserved']) {
  test(`regression 2: verified non-delivery (${how}) in the original scope allows exactly one resend after rotation`, async () => {
    const s = sub(), api = fakeApi({ opState: true, ...(how === 'expired' ? { dieBeforeComplete: 1 } : {}),
      ...(how === 'never_reserved' ? { status: undefined } : {}) });
    let first;
    if (how === 'expired') first = await run(s, { fetch: api });                         // reserved under KEY, never completed
    else { const cut = recordIntent(s, [], { attempt: 'run.1', key: KEY }); first = { outcome: 'uncertain', log: cut.entries }; }   // lost before the POST
    assert.equal(first.outcome, 'uncertain'); assert.equal(api.completions(), 0);
    api.rotate(KEY, ROTATED); api.advance(10 * 60 * 1000);
    const rec = await reconcile(first.log, s.dispatchId, { key: ROTATED, fetch: api, now: api.now() });
    assert.equal(rec.finding, 'not_delivered_verified');
    assert.equal(rec.operationState.state, how === 'expired' ? 'expired' : 'none');
    assert.equal(rec.originalScope, keyScope(KEY));
    const resolved = [...first.log, resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: rec })];
    assert.equal(resolved.at(-1).proof.originalScope, keyScope(KEY));
    const firstBody = api.calls.find(c => c.url.endsWith('/v1/check'))?.init.body;
    const resend = await run(s, { priorLog: resolved, attempt: 'run.2', key: ROTATED, fetch: api });
    assert.equal(resend.outcome, 'delivered');
    const last = api.calls.filter(c => c.url.endsWith('/v1/check')).at(-1).init;
    assert.equal(last.headers['idempotency-key'], s.dispatchId);                         // same dispatch ID
    if (firstBody) assert.equal(last.body, firstBody);                                    // same body
    assert.equal(api.completions(), 1, 'exactly one completion overall');
    const postsAfter = api.posts();
    const again = await run(s, { priorLog: resend.log, attempt: 'run.3', key: ROTATED, fetch: api });
    assert.equal(again.outcome, 'duplicate'); assert.equal(api.posts(), postsAfter, 'second resend blocked');
    assert.throws(() => resolve(resend.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: rec }), e => e.code === 'resolve');
    assert.equal(api.completions(), 1);
  });
}

test('one verified release authorises one resend only: if that resend is also lost, it is blocked again', async () => {
  const s = sub(), api = fakeApi({ opState: true, dieBeforeComplete: 1 });
  const first = await run(s, { fetch: api });
  api.advance(10 * 60 * 1000);
  const rec = await reconcile(first.log, s.dispatchId, { key: KEY, fetch: api, now: api.now() });
  const resolved = [...first.log, resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: rec })];
  const lost = await run(s, { priorLog: resolved, attempt: 'run.2', fetch: fakeApi({ throwWith: new TypeError('reset') }) });
  assert.equal(lost.outcome, 'uncertain');
  await assert.rejects(run(s, { priorLog: lost.log, attempt: 'run.3', fetch: api }), e => e.code === 'reconcile_first');
  // The old release does not carry over to the new intent.
  assert.throws(() => resolve(lost.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: rec }), e => e.code === 'unproven');
});

// Each release condition on its own: start from a genuinely verified reconciliation, change one property, re-seal it
// (so only that condition stands between it and a resend), and the release must be refused.
test('a not_delivered release needs every binding: scope, attempt, time, finding, seal, scoped intent', async () => {
  const s = sub(), api = fakeApi({ opState: true, dieBeforeComplete: 1 });
  const first = await run(s, { fetch: api });
  api.advance(10 * 60 * 1000);
  const good = await reconcile(first.log, s.dispatchId, { key: KEY, fetch: api, now: api.now() });
  assert.equal(good.finding, 'not_delivered_verified');
  const args = r => ({ dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, reconciliation: r });
  const reseal = ({ evidenceSha256: _, ...r }) => ({ ...r, evidenceSha256: sha256(r) });
  assert.equal(resolve(first.log, args(good)).state, 'resolved');
  for (const [what, r] of [
    ['other scope', reseal({ ...good, originalScope: keyScope(ROTATED) })],
    ['other attempt', reseal({ ...good, intentAttempt: 'run.9' })],
    ['other intent time', reseal({ ...good, intentAt: '2020-01-01T00:00:00.000Z' })],
    ['evidence older than the intent', reseal({ ...good, operationState: { ...good.operationState, observedAt: '2020-01-01T00:00:00.000Z' } })],
    ['finding not verified', reseal({ ...good, finding: 'unproven' })],
    ['completed state', reseal({ ...good, operationState: { ...good.operationState, state: 'outbox' } })],
    ['edited without resealing', { ...good, finding: 'not_delivered_verified', operationState: { ...good.operationState, state: 'cancelled', attempt: 7 } }],
  ]) assert.throws(() => resolve(first.log, args(r)), e => e.code === 'unproven', what);
  const legacy = first.log.map(({ keyScope: _, ...e }) => e);
  assert.throws(() => resolve(legacy, args(good)), e => e.code === 'unproven' && /legacy/.test(e.message));
});

test('an operation-state answer for another scope, operation or request is not evidence', async () => {
  const s = sub(), api = fakeApi({ opState: true, dieBeforeComplete: 1 });
  const first = await run(s, { fetch: api });
  api.advance(10 * 60 * 1000);
  for (const field of ['keyScope', 'idempotencyKey', 'requestDigest']) {
    const lying = async (url, init) => { const res = await api(url, init);
      if (!url.endsWith('/v1/operations/lookup')) return res;
      const b = await res.json(); return new Response(JSON.stringify({ ...b, [field]: field === 'keyScope' ? keyScope(ROTATED) : 'x' }), { status: 200 }); };
    const r = await reconcile(first.log, s.dispatchId, { key: KEY, fetch: lying, now: api.now() });
    assert.equal(r.finding, 'unproven', field); assert.equal(r.operationState, null);
  }
});
