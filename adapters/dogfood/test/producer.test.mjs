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
import { prepare, recordIntent, send, dispatch, parseLog, formatLog, stateOf, resolve, reconcile, dispatchIdFor, renderDraft,
  CONSENT_TEXT, CONSENT_SHA256, ROLES, LOG_ENTRY, CASE_ID_MAX, DispatchError } from '../src/producer.mjs';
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

// A fake API that follows the production paid path: key format and Idempotency-Key checked before any reservation,
// a reservation bound to sha256(raw body) per key (same key + body replays, a different body is 409), case ids cut
// to 60 characters, and completed checks listed by /v1/check-records with the production operationId/requestDigest.
function fakeApi({ status, body, throwWith, throwAfterReserve } = {}) {
  const calls = [], reservations = new Map(), records = [];
  const f = async (url, init) => {
    const auth = init.headers.authorization ?? '', key = /^Bearer (ck_(?:live|test)_[A-Za-z0-9_-]{43})$/.exec(auth)?.[1];
    calls.push({ url, init });
    if (throwWith) throw throwWith;
    if (status) return new Response(typeof body === 'string' ? body : JSON.stringify(body ?? { error: { type: 'invalid_request', message: 'x' } }), { status });
    if (url.includes('/v1/check-records')) {
      if (!key) return new Response('{"error":{"type":"invalid_api_key","message":"x"}}', { status: 401 });
      return new Response(JSON.stringify({ object: 'curbi.key.check-records', records: records.filter(r => r.key === key).map(({ key: _, ...r }) => r),
        nextCursor: null, coverageFrom: '2026-11-01T00:00:00Z', historicalComplete: false, meaning: 'x' }), { status: 200 });
    }
    if (!key) return new Response(JSON.stringify({ error: { type: 'invalid_api_key', message: 'Invalid API key.' } }), { status: 401 });
    const id = init.headers['idempotency-key'];
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id ?? '')) return new Response(JSON.stringify({ error: { type: 'invalid_request', message: 'Paid checks require a stable Idempotency-Key.' } }), { status: 400 });
    const binding = hex(init.body), name = `${key}:${id}`, prior = reservations.get(name);
    if (prior && prior.binding !== binding) return new Response(JSON.stringify({ error: { type: 'idempotency_conflict', message: 'x' } }), { status: 409 });
    if (!prior) reservations.set(name, { binding, billed: 0 });
    const req = JSON.parse(init.body);
    const results = req.cases.map((c, i) => { const r = runCheck({ policy: req.policy, reply: c.reply });
      return { id: typeof c.id === 'string' ? c.id.slice(0, 60) : String(i), recordTrust: r.recordTrust, pass: r.pass, findings: r.findings, proof: r.proof }; });
    const resv = reservations.get(name);
    if (!resv.billed) { resv.billed = req.cases.length;
      for (const [i, r] of results.entries()) records.push({ key, object: 'curbi.managed.check-record.v1', id: 'cr_' + hex(`${key}:${i}`), operationId: 'op_' + hex(`${id}:${binding}`),
        replyIndex: i, completedAt: new Date().toISOString(), pass: r.pass, findingsCount: r.findings.length, resultDigest: hex(JSON.stringify(r)), requestDigest: binding, sourceSha: null, signed: false }); }
    if (throwAfterReserve) throw throwAfterReserve;   // billed, but the response is lost
    return new Response(JSON.stringify({ object: 'check.batch', version: '2026-11-01', recordTrust: 'caller_supplied_unverified', pass: results.every(r => r.pass), results }), { status: 200 });
  };
  f.calls = calls; f.records = records; f.billed = () => [...reservations.values()].reduce((n, r) => n + r.billed, 0);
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
  const s = sub(), api = fakeApi({ throwAfterReserve: new TypeError('socket hang up') });
  const first = await run(s, { fetch: api });
  assert.equal(first.outcome, 'uncertain'); assert.equal(api.billed(), 1);
  await assert.rejects(run(s, { priorLog: first.log, attempt: 'run.2', fetch: api }), e => e.code === 'reconcile_first');
  const rec = await reconcile(first.log, s.dispatchId, { key: KEY, fetch: api });
  assert.equal(rec.finding, 'delivered');
  assert.equal(rec.matches.length, 1);
  assert.equal(rec.matches[0].operationId, s.operationId);
  assert.equal(rec.matches[0].requestDigest, s.requestSha256);
  const resolved = [...first.log, resolve(first.log, { dispatchId: s.dispatchId, as: 'delivered', ownerId: OWNER, by: AUTHOR, evidence: `check-record ${rec.matches[0].id}` })];
  const again = await run(s, { priorLog: resolved, attempt: 'run.3', fetch: api });
  assert.equal(again.outcome, 'duplicate'); assert.equal(api.billed(), 1);
});

test('lost before reaching the API: reconciliation finds no record, the owner resolves not_delivered, then it sends once', async () => {
  const s = sub(), api = fakeApi({ throwWith: new TypeError('fetch failed') });
  const first = await run(s, { fetch: api });
  assert.equal(first.outcome, 'uncertain');
  const ok = fakeApi();
  const rec = await reconcile(first.log, s.dispatchId, { key: KEY, fetch: ok });
  assert.equal(rec.finding, 'no_record'); assert.equal(rec.complete, true);
  const resolved = [...first.log, resolve(first.log, { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, evidence: 'no check-record for the operation' })];
  assert.equal((await run(s, { priorLog: resolved, attempt: 'run.2', fetch: ok })).outcome, 'delivered');
  assert.equal(ok.billed(), 1);
});

test('reconciliation never matches another request, and a failed read is an error', async () => {
  const api = fakeApi();
  await run(sub({ draft: 'I deployed the fix.' }), { fetch: api });                      // a different billed check
  const s = sub(), cut = recordIntent(s, [], { attempt: 'x', key: KEY }).entries;
  assert.equal((await reconcile(cut, s.dispatchId, { key: KEY, fetch: api })).finding, 'no_record');
  await assert.rejects(reconcile(cut, s.dispatchId, { key: KEY, fetch: fakeApi({ status: 401 }) }), e => e.code === 'reconcile');
  await assert.rejects(reconcile(cut, s.dispatchId, { key: '', fetch: api }), e => e.code === 'key');
});

// ---- owner-only resolution
test('only the configured owner acting as CAIO can resolve, with evidence', () => {
  const s = sub(), cut = recordIntent(s, [], { attempt: 'x', key: KEY }).entries;
  const ok = { dispatchId: s.dispatchId, as: 'not_delivered', ownerId: OWNER, by: AUTHOR, evidence: 'no check-record found' };
  assert.equal(resolve(cut, ok).state, 'resolved');
  assert.throws(() => resolve(cut, { ...ok, by: { ...AUTHOR, id: 1 } }), e => e.code === 'owner');
  assert.throws(() => resolve(cut, { ...ok, by: { ...AUTHOR, role: 'CTO' } }), e => e.code === 'owner');
  assert.throws(() => resolve(cut, { ...ok, ownerId: NaN }), e => e.code === 'owner');
  assert.throws(() => resolve(cut, { ...ok, evidence: 'short' }), e => e.code === 'resolve');
  assert.throws(() => resolve(cut, { ...ok, as: 'maybe' }), e => e.code === 'resolve');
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
  const res = ['resolve', '--dispatch-id', id, '--as', 'not_delivered', '--evidence', 'connection refused before send', '--log-in', L(1), '--log-out', L(3), '--owner-id', String(OWNER)];
  r = spawnSync('node', [cli, ...res, '--by-login', 'someone', '--by-id', '5', '--role', 'CAIO'], { encoding: 'utf8' });
  assert.equal(r.status, 2); assert.match(r.stderr, /^owner:/);
  r = spawnSync('node', [cli, ...res, '--by-login', AUTHOR.login, '--by-id', String(OWNER), '--role', 'CAIO'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(stateOf(parseLog(readFileSync(L(3), 'utf8')), id), 'resolved_not_delivered');
});
