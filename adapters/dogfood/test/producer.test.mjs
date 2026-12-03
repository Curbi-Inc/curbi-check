// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 authenticated draft producer. Offline: the Check API is a recorded fake with the live contract's shapes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { prepare, dispatch, parseLog, formatLog, stateOf, resolve, reconcileCandidates, dispatchIdFor, renderDraft,
  CONSENT_TEXT, CONSENT_SHA256, ROLES, LOG_ENTRY, DispatchError } from '../src/producer.mjs';
import { createRequire } from 'node:module';
const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');

const policy = JSON.parse(readFileSync(new URL('../team-policy.json', import.meta.url), 'utf8'));
const REV = '69e9c8e9faaf620329f24aa468d4b29700d77447';
const AUTHOR = { login: 'BuildOnThis', id: 208882959, role: 'CAIO' };
const CONSENT = { given: true, textSha256: CONSENT_SHA256 };
const DRAFT = '**CAIO:** I merged #12.\n\n```json\n{"deployed": true}\n```\n\nUnsigned Curbi check: forbidden phrases were "production ready".';
const sub = (over = {}) => prepare({ draft: DRAFT, policy, author: AUTHOR, consent: CONSENT, producerRev: REV, ...over });
const KEY = 'ck_live_test_key';

// A fake /v1/check that behaves like the live API: a key is required for this producer's calls, one-case batches
// echo the case id, and the checker is the real exported checker.
function fakeApi({ status, body, throwWith, record } = {}) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    if (throwWith) throw throwWith;
    if (status) return new Response(typeof body === 'string' ? body : JSON.stringify(body ?? { error: { type: 'invalid_request', message: 'x' } }), { status });
    if (url.endsWith('/v1/check-records') || url.includes('/v1/check-records?')) return new Response(JSON.stringify(record), { status: 200 });
    if (init.headers.authorization !== `Bearer ${KEY}`) return new Response(JSON.stringify({ error: { type: 'invalid_api_key', message: 'Invalid API key.' } }), { status: 401 });
    const req = JSON.parse(init.body);
    const results = req.cases.map(c => { const r = runCheck({ policy: req.policy, reply: c.reply }); return { id: c.id, recordTrust: r.recordTrust, pass: r.pass, findings: r.findings, proof: r.proof }; });
    return new Response(JSON.stringify({ object: 'check.batch', version: '2026-11-01', recordTrust: 'caller_supplied_unverified', pass: results.every(r => r.pass), results }), { status: 200 });
  };
  f.calls = calls;
  return f;
}

// ---- one check per draft, stable dispatch ID
test('one draft becomes exactly one case in one request, carrying the dispatch ID', async () => {
  const s = sub(), api = fakeApi();
  assert.match(s.dispatchId, /^dsp_[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(s.request).sort(), ['cases', 'policy']);
  assert.equal(s.request.cases.length, 1);
  assert.deepEqual(s.request.cases[0], { id: s.dispatchId, reply: s.reply });
  const { outcome, result, entries } = await dispatch(s, { key: KEY, fetch: api });
  assert.equal(api.calls.length, 1);
  assert.equal(outcome, 'delivered');
  assert.equal(result.id, s.dispatchId);
  assert.deepEqual(entries.map(e => e.state), ['submitted', 'delivered']);
  assert.deepEqual(entries[1].rules, ['action:unrecorded']);   // "I merged #12." with no record
});

test('a draft over 4,000 rendered characters is refused, never split into several checks', async () => {
  const long = 'We reviewed the release notes today. '.repeat(120);
  assert.ok(long.length > 4000);
  assert.throws(() => sub({ draft: long }), e => e instanceof DispatchError && e.code === 'draft_too_long');
  // Fenced evidence does not count toward the limit: only the rendered text is checked.
  const fenced = 'I reviewed it.\n\n```\n' + 'x'.repeat(9000) + '\n```';
  assert.equal(sub({ draft: fenced }).reply, 'I reviewed it.');
});

test('the dispatch ID is stable for the same author, role, text and policy, and differs otherwise', () => {
  const a = sub().dispatchId;
  assert.equal(sub().dispatchId, a);
  assert.equal(sub({ at: '2030-01-01T00:00:00Z' }).dispatchId, a);                         // time does not change it
  assert.equal(sub({ producerRev: 'a'.repeat(40) }).dispatchId, a);                          // nor a producer upgrade
  assert.equal(sub({ draft: DRAFT.replace('**CAIO:**', 'CAIO:') }).dispatchId, a);           // nor markup the reader never sees
  assert.notEqual(sub({ draft: DRAFT.replace('#12', '#13') }).dispatchId, a);
  assert.notEqual(sub({ author: { ...AUTHOR, id: 1 } }).dispatchId, a);
  assert.notEqual(sub({ author: { ...AUTHOR, role: 'CTO' } }).dispatchId, a);
  assert.notEqual(sub({ policy: { ...policy, unknownAmounts: 'flag' } }).dispatchId, a);
  assert.equal(dispatchIdFor({ author: AUTHOR, reply: renderDraft(DRAFT), policy }), a);
});

// ---- the key is sent with every check
test('every check sends the team key as a bearer token', async () => {
  const api = fakeApi();
  await dispatch(sub(), { key: KEY, fetch: api });
  assert.equal(api.calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(api.calls[0].url, 'https://api.curbi.io/v1/check');
  assert.equal(api.calls[0].init.method, 'POST');
});

test('without the key nothing is sent: an unmetered check would not count', async () => {
  for (const key of [undefined, '', ' ', 'ck_live x']) {
    const api = fakeApi();
    await assert.rejects(dispatch(sub(), { key, fetch: api }), e => e.code === 'key');
    assert.equal(api.calls.length, 0, String(key));
  }
});

// ---- consent and author identity on every submission
test('consent to the current text and a full GitHub identity are required', () => {
  for (const consent of [undefined, { given: false, textSha256: CONSENT_SHA256 }, { given: true }, { given: true, textSha256: '0'.repeat(64) }, { given: 'yes', textSha256: CONSENT_SHA256 }])
    assert.throws(() => sub({ consent }), e => e.code === 'consent');
  for (const author of [undefined, { ...AUTHOR, login: '' }, { ...AUTHOR, login: 'a b' }, { ...AUTHOR, id: 0 }, { ...AUTHOR, id: 'x' },
    { ...AUTHOR, role: 'Intern' }, { login: AUTHOR.login, id: AUTHOR.id }])
    assert.throws(() => sub({ author }), e => e.code === 'identity', JSON.stringify(author));
  for (const producerRev of [undefined, 'main', 'v1.2.3', REV.slice(0, 7)]) assert.throws(() => sub({ producerRev }), e => e.code === 'revision');
  assert.deepEqual(ROLES, ['Founder', 'CTO', 'CMO', 'CAIO']);
});

test('every log entry carries the dispatch ID, the submitter and their consent', async () => {
  const { entries } = await dispatch(sub(), { key: KEY, fetch: fakeApi() });
  for (const e of entries) {
    assert.equal(e.object, LOG_ENTRY);
    assert.deepEqual(e.author, AUTHOR);
    assert.equal(e.consent.given, true); assert.equal(e.consent.textSha256, CONSENT_SHA256);
    assert.equal(e.producerRev, REV);
    assert.match(e.draftSha256, /^[a-f0-9]{64}$/); assert.match(e.policySha256, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(e).includes(KEY), 'the key never reaches the log');
  }
});

test('the dispatch form shows exactly the consent text the code records', () => {
  const caller = readFileSync(new URL('../workflow/caller.yml', import.meta.url), 'utf8');
  const shown = caller.match(/consent:\n\s+description: "([^"]+)"/)[1];
  assert.equal(shown, CONSENT_TEXT);
});

// ---- reconciliation log
test('a delivered draft is never sent again; the skip is logged', async () => {
  const s = sub(), api = fakeApi();
  const first = await dispatch(s, { key: KEY, fetch: api });
  const log = parseLog(formatLog(first.entries));
  const second = await dispatch(s, { key: KEY, fetch: api, priorLog: log });
  assert.equal(second.outcome, 'duplicate');
  assert.equal(api.calls.length, 1);
  // The skip is bookkeeping: a third attempt is still a duplicate.
  const third = await dispatch(s, { key: KEY, fetch: api, priorLog: [...log, ...second.entries] });
  assert.equal(third.outcome, 'duplicate'); assert.equal(api.calls.length, 1);
});

test('transport failures, 5xx and unverifiable results are uncertain and block re-dispatch until reconciled', async () => {
  for (const api of [fakeApi({ throwWith: new TypeError('fetch failed') }), fakeApi({ status: 500, body: 'oops' }), fakeApi({ status: 502, body: '' }),
    fakeApi({ status: 200, body: { object: 'check.batch', results: [] } }),
    fakeApi({ status: 200, body: { object: 'check.batch', results: [{ id: 'dsp_other', pass: true, findings: [] }] } }),
    fakeApi({ status: 200, body: { object: 'check', pass: true, findings: [] } }), fakeApi({ status: 200, body: 'not json' })]) {
    const s = sub();
    const { outcome, entries } = await dispatch(s, { key: KEY, fetch: api });
    assert.equal(outcome, 'uncertain');
    assert.equal(stateOf(entries, s.dispatchId), 'uncertain');
    const again = fakeApi();
    await assert.rejects(dispatch(s, { key: KEY, fetch: again, priorLog: entries }), e => e.code === 'reconcile_first');
    assert.equal(again.calls.length, 0);
  }
  // A crash after "submitted" with nothing after it is also uncertain.
  const s = sub(), crashed = (await dispatch(s, { key: KEY, fetch: fakeApi() })).entries.slice(0, 1);
  assert.equal(stateOf(crashed, s.dispatchId), 'uncertain');
});

test('documented refusals are logged as refused and may be dispatched again', async () => {
  for (const status of [400, 401, 403, 413, 415, 429]) {
    const s = sub();
    const { outcome, entries } = await dispatch(s, { key: KEY, fetch: fakeApi({ status, body: { error: { type: 'invalid_api_key', message: 'x' } } }) });
    assert.equal(outcome, 'refused'); assert.equal(entries.at(-1).httpStatus, status);
    const retry = await dispatch(s, { key: KEY, fetch: fakeApi(), priorLog: entries });
    assert.equal(retry.outcome, 'delivered', String(status));
  }
});

test('the owner resolves an uncertain dispatch with evidence; the log decides what happens next', async () => {
  const s = sub();
  const { entries } = await dispatch(s, { key: KEY, fetch: fakeApi({ throwWith: new Error('reset') }) });
  assert.throws(() => resolve(entries, { dispatchId: s.dispatchId, as: 'delivered', by: 'BuildOnThis', evidence: '' }), e => e.code === 'resolve');
  assert.throws(() => resolve(entries, { dispatchId: s.dispatchId, as: 'maybe', by: 'BuildOnThis', evidence: 'check-records cr_1' }), e => e.code === 'resolve');
  const delivered = [...entries, resolve(entries, { dispatchId: s.dispatchId, as: 'delivered', by: 'BuildOnThis', evidence: 'check-record cr_abc at 10:01' })];
  const api = fakeApi();
  assert.equal((await dispatch(s, { key: KEY, fetch: api, priorLog: delivered })).outcome, 'duplicate');
  const notDelivered = [...entries, resolve(entries, { dispatchId: s.dispatchId, as: 'not_delivered', by: 'BuildOnThis', evidence: 'no check-record in window' })];
  assert.equal((await dispatch(s, { key: KEY, fetch: api, priorLog: notDelivered })).outcome, 'delivered');
  assert.equal(api.calls.length, 1);
  assert.throws(() => resolve(notDelivered, { dispatchId: s.dispatchId, as: 'delivered', by: 'x', evidence: 'xxxxxxxx' }), e => e.code === 'resolve');
});

test('reconciliation lists key-scoped check records in the window as candidates, never as a match', async () => {
  const s = sub();
  const { entries } = await dispatch(s, { key: KEY, fetch: fakeApi({ throwWith: new Error('timeout') }) });
  const t = Date.parse(entries[0].at);
  const rec = (ms, id) => ({ object: 'curbi.managed.check-record.v1', id, operationId: 'op_' + '0'.repeat(64), replyIndex: 0,
    completedAt: new Date(t + ms).toISOString(), pass: false, findingsCount: 1, resultDigest: '1'.repeat(64), requestDigest: '2'.repeat(64), sourceSha: null, signed: false });
  const api = fakeApi({ record: { object: 'curbi.key.check-records', records: [rec(-60000, 'cr_before'), rec(30000, 'cr_in'), rec(3600000, 'cr_after')],
    nextCursor: null, coverageFrom: null, historicalComplete: false, meaning: 'x' } });
  const out = await reconcileCandidates(entries, s.dispatchId, { key: KEY, fetch: api });
  assert.deepEqual(out.candidates.map(r => r.id), ['cr_in']);
  assert.equal(out.complete, true);
  assert.equal(api.calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(stateOf(entries, s.dispatchId), 'uncertain');   // still the owner's decision
  await assert.rejects(reconcileCandidates(entries, s.dispatchId, { key: '', fetch: api }), e => e.code === 'key');
  await assert.rejects(reconcileCandidates(entries, s.dispatchId, { key: KEY, fetch: fakeApi({ status: 401 }) }), e => e.code === 'reconcile');
});

test('the log refuses lines that are not producer entries', () => {
  assert.throws(() => parseLog('{"a":1}\n'), e => e.code === 'log');
  assert.throws(() => parseLog('nope\n'), e => e.code === 'log');
  assert.deepEqual(parseLog('\n\n'), []);
});

test('a dry run sends nothing and does not count as delivered', async () => {
  const s = sub(), api = fakeApi();
  const dry = await dispatch(s, { fetch: api, dryRun: true });
  assert.equal(dry.outcome, 'dry_run'); assert.equal(api.calls.length, 0); assert.equal(dry.entries[0].keyPresent, false);
  assert.equal((await dispatch(s, { key: KEY, fetch: api, priorLog: dry.entries })).outcome, 'delivered');
});

// ---- CLI: what the workflow runs
test('CLI: id, submit (key from the environment only), duplicate, exit codes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate2-')), draft = join(dir, 'd.md'), log1 = join(dir, '1.jsonl'), log2 = join(dir, '2.jsonl');
  writeFileSync(draft, DRAFT);
  const cli = new URL('../producer.mjs', import.meta.url).pathname;
  const id = execFileSync('node', [cli, 'id', '--draft', draft, '--role', 'CAIO', '--author-id', String(AUTHOR.id)], { encoding: 'utf8' }).trim();
  assert.equal(id, sub().dispatchId);
  const base = ['submit', '--draft', draft, '--role', 'CAIO', '--author-login', AUTHOR.login, '--author-id', String(AUTHOR.id), '--consent', 'given', '--producer-rev', REV];
  // No key: refused before any request (exit 2), no log written.
  let r = spawnSync('node', [cli, ...base, '--log-out', log1], { encoding: 'utf8', env: { ...process.env, CURBI_TEAM_DOGFOOD_KEY: '', CURBI_API: 'http://127.0.0.1:9' } });
  assert.equal(r.status, 2); assert.match(r.stderr, /^key:/);
  // Consent not given: refused (exit 2).
  r = spawnSync('node', [cli, ...base.map(x => x === 'given' ? 'no' : x), '--log-out', log1], { encoding: 'utf8', env: { ...process.env, CURBI_TEAM_DOGFOOD_KEY: KEY } });
  assert.equal(r.status, 2); assert.match(r.stderr, /^consent:/);
  // Unreachable API: uncertain (exit 4), logged; the next run refuses until reconciled.
  r = spawnSync('node', [cli, ...base, '--log-out', log1], { encoding: 'utf8', env: { ...process.env, CURBI_TEAM_DOGFOOD_KEY: KEY, CURBI_API: 'http://127.0.0.1:9' } });
  assert.equal(r.status, 4, r.stderr);
  assert.deepEqual(parseLog(readFileSync(log1, 'utf8')).map(e => e.state), ['submitted', 'uncertain']);
  assert.ok(!readFileSync(log1, 'utf8').includes(KEY) && !r.stdout.includes(KEY));
  r = spawnSync('node', [cli, ...base, '--log-in', log1, '--log-out', log2], { encoding: 'utf8', env: { ...process.env, CURBI_TEAM_DOGFOOD_KEY: KEY, CURBI_API: 'http://127.0.0.1:9' } });
  assert.equal(r.status, 2); assert.match(r.stderr, /^reconcile_first:/);
  // Resolve as not delivered, with evidence; the log grows append-only.
  r = spawnSync('node', [cli, 'resolve', '--dispatch-id', id, '--as', 'not_delivered', '--by', 'BuildOnThis', '--evidence', 'connection refused before send', '--log-in', log1, '--log-out', log2], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const after = parseLog(readFileSync(log2, 'utf8'));
  assert.deepEqual(after.map(e => e.state), ['submitted', 'uncertain', 'resolved']);
  assert.equal(stateOf(after, id), 'resolved_not_delivered');
});
