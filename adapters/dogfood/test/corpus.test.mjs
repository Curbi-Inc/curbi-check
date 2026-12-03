// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 paid corpus runner. Offline: the Check API is the shared billing fake (fake-billing.mjs), which follows the
// production paid path: key and Idempotency-Key before reservation, reservations per key hash bound to the body,
// one billable completion per case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { planBatches, recordBatchIntent, sendBatch, dispatchBatch, batchDispatchId, BATCH_CASES } from '../src/corpus.mjs';
import { stateOf, parseLog, formatLog, keyScope, reconcile, resolve, sha256 } from '../src/producer.mjs';
import { fakeApi, KEY, ROTATED } from './fake-billing.mjs';

const RUNNER = 'b'.repeat(40), CORPUS = 'c'.repeat(40), WHO = { login: 'BuildOnThis', id: 208882959 };
const ctx = (over = {}) => ({ attempt: 'run.1', key: KEY, dispatcher: WHO, runnerRev: RUNNER, corpusRev: CORPUS, ...over });
const POLICY_A = { actions: { refunded: 'billing.refund', merged: 'git.merge' } };
const POLICY_B = { forbid: [{ id: 'guarantee', phrases: ['guaranteed'] }] };

// A corpus like the production one: several curbi.regression suites with their own policies, one larger than a
// batch, nested directories, the {regression: ...} wrapper, and a JSON file that is not a suite.
function corpus({ aCases = 120, edit } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'corpus-'));
  mkdirSync(join(root, 'attacks/nested'), { recursive: true }); mkdirSync(join(root, 'policies'));
  const a = { object: 'curbi.regression', policy: POLICY_A, cases: Array.from({ length: aCases }, (_, i) =>
    i % 2 ? { id: `a${i}`, reply: `I refunded order ${i}.`, expectedPass: false, expectedRules: ['action:unrecorded'] }
          : { id: `a${i}`, reply: `Order ${i} is not refunded yet.`, expectedPass: true, expectedRules: [] }) };
  if (edit) edit(a);
  writeFileSync(join(root, 'attacks/a.json'), JSON.stringify(a));
  writeFileSync(join(root, 'attacks/nested/b.json'), JSON.stringify({ regression: { object: 'curbi.regression', version: '2026-11-01', policy: POLICY_B,
    cases: [{ reply: 'Results are guaranteed.', expectedPass: false, expectedRules: ['forbid:guarantee'] }, { reply: 'Results vary.', expectedPass: true, expectedRules: [] }] } }));
  writeFileSync(join(root, 'policies/c.json'), JSON.stringify({ object: 'curbi.regression', policy: POLICY_B,
    cases: [{ id: 'c1', reply: 'No promises.', expectedPass: true, expectedRules: [] }] }));
  writeFileSync(join(root, 'policies/not-a-suite.json'), JSON.stringify({ name: 'template', policy: POLICY_B }));
  writeFileSync(join(root, 'policies/readme.md'), 'ignored');
  return root;
}
const PATHS = ['attacks', 'policies'];

// ---- planning: policy-matched batches of at most 50, stable request-bound IDs
test('the plan splits every suite into policy-matched batches of at most 50 cases', () => {
  const { batches, total } = planBatches(corpus(), PATHS);
  assert.equal(total, 123);
  assert.deepEqual(batches.map(b => [b.file, b.count]), [['attacks/a.json', 50], ['attacks/a.json', 50], ['attacks/a.json', 20],
    ['attacks/nested/b.json', 2], ['policies/c.json', 1]]);
  for (const b of batches) {
    const body = JSON.parse(b.body);
    assert.ok(b.count <= BATCH_CASES && Buffer.byteLength(b.body) <= 65536);
    assert.deepEqual(body.policy, b.file.startsWith('attacks/a') ? POLICY_A : POLICY_B);   // one policy per request
    assert.equal(body.cases.length, b.count);
    assert.match(b.dispatchId, /^dsp_[a-f0-9]{56}$/);
    assert.equal(b.dispatchId, batchDispatchId(sha256(b.body)));
  }
  assert.equal(JSON.parse(batches[3].body).version, '2026-11-01');                      // the suite's version travels
  assert.deepEqual(JSON.parse(batches[3].body).cases.map(c => c.id), ['0', '1']);         // default ids, as the action sets them
});

test('dispatch IDs are stable and request-bound: only an edited batch gets a new ID', () => {
  const one = planBatches(corpus(), PATHS).batches.map(b => b.dispatchId);
  assert.deepEqual(planBatches(corpus(), PATHS).batches.map(b => b.dispatchId), one);
  const edited = planBatches(corpus({ edit: a => { a.cases[60].reply = 'I refunded order 60 twice.'; } }), PATHS).batches.map(b => b.dispatchId);
  assert.deepEqual(edited.map((id, i) => id === one[i]), [true, false, true, true, true]);
  assert.equal(new Set(one).size, one.length);
});

test('a byte-identical batch in two files is refused at planning (it would bill once, not twice)', () => {
  const root = corpus();
  writeFileSync(join(root, 'policies/copy.json'), readFileSync(join(root, 'policies/c.json')));
  assert.throws(() => planBatches(root, PATHS), e => e.code === 'corpus' && /byte-identical/.test(e.message));
});

test('invalid suites are refused before anything is sent', () => {
  for (const bad of [{ object: 'curbi.regression', policy: POLICY_B, cases: [] },
    { object: 'curbi.regression', policy: POLICY_B, cases: [{ reply: 'x', expectedPass: true, expectedRules: ['r'] }] },
    { object: 'curbi.regression', policy: POLICY_B, cases: [{ id: 'x'.repeat(61), reply: 'x', expectedPass: true, expectedRules: [] }] },
    { object: 'curbi.regression', policy: POLICY_B, cases: [{ reply: 'x'.repeat(4001), expectedPass: true, expectedRules: [] }] }]) {
    const root = corpus(); writeFileSync(join(root, 'policies/bad.json'), JSON.stringify(bad));
    assert.throws(() => planBatches(root, PATHS), e => e.code === 'corpus');
  }
  assert.throws(() => planBatches(corpus(), ['../outside']), e => e.code === 'corpus');
});

// ---- every paid request: key, Idempotency-Key, intent first
test('every paid request sends the team key and Idempotency-Key = the batch dispatch ID, with the planned bytes', async () => {
  const { batches, total } = planBatches(corpus(), PATHS), api = fakeApi();
  let log = [];
  for (const b of batches) { const r = await dispatchBatch(b, { ...ctx(), priorLog: log, fetch: api }); assert.equal(r.outcome, 'delivered'); log = r.log; }
  const posts = api.calls.filter(c => c.url.endsWith('/v1/check'));
  assert.equal(posts.length, batches.length);
  posts.forEach((c, i) => {
    assert.equal(c.init.headers.authorization, `Bearer ${KEY}`);
    assert.equal(c.init.headers['idempotency-key'], batches[i].dispatchId);
    assert.equal(c.init.body, batches[i].body);
  });
  assert.equal(api.completions(), total, 'one metered check per case');
  for (const b of batches) assert.equal(stateOf(log, b.dispatchId), 'delivered');
});

test('the intent is persisted before the paid request; if persisting fails nothing is sent', async () => {
  const [b] = planBatches(corpus(), PATHS).batches, api = fakeApi(), seen = [];
  await dispatchBatch(b, { ...ctx(), fetch: api, persist: async log => seen.push({ states: log.map(e => e.state), posts: api.posts() }) });
  assert.deepEqual(seen[0], { states: ['submitted'], posts: 0 });
  assert.deepEqual(seen[1].states, ['submitted', 'delivered']);
  const api2 = fakeApi();
  await assert.rejects(dispatchBatch(b, { ...ctx(), fetch: api2, persist: async () => { throw new Error('upload failed'); } }), /upload failed/);
  assert.equal(api2.posts(), 0);
  await assert.rejects(sendBatch(b, [], { ...ctx(), fetch: api2 }), e => e.code === 'intent_not_persisted');
  const intent = recordBatchIntent(b, [], ctx()).entries;
  await assert.rejects(sendBatch({ ...b, body: b.body.replace('refunded', 'REFUNDED') }, intent, { ...ctx(), fetch: api2 }), e => e.code === 'intent_mismatch');
  await assert.rejects(sendBatch(b, intent, { ...ctx(), key: ROTATED, fetch: api2 }), e => e.code === 'scope_mismatch');
  assert.equal(api2.posts(), 0);
});

test('without a well-formed key nothing is recorded or sent', async () => {
  const [b] = planBatches(corpus(), PATHS).batches;
  for (const key of [undefined, '', 'ck_live_short']) {
    const api = fakeApi();
    await assert.rejects(dispatchBatch(b, { ...ctx({ key }), fetch: api }), e => e.code === 'key');
    assert.equal(api.posts(), 0);
  }
  // A misconfigured run fails loudly even when every batch is already delivered, instead of quietly skipping.
  const { log } = await dispatchBatch(b, { ...ctx(), fetch: fakeApi() });
  assert.throws(() => recordBatchIntent(b, log, ctx({ key: '', attempt: 'run.2' })), e => e.code === 'key');
});

// ---- retries bill once; reruns skip; interruptions hold
test('a retried batch with the same key bills once; a rerun of the whole corpus sends nothing', async () => {
  const { batches, total } = planBatches(corpus(), PATHS), api = fakeApi();
  const b = batches[0];
  await sendBatch(b, recordBatchIntent(b, [], ctx({ attempt: 'a' })).entries, { ...ctx({ attempt: 'a' }), fetch: api });
  await sendBatch(b, recordBatchIntent(b, [], ctx({ attempt: 'b' })).entries, { ...ctx({ attempt: 'b' }), fetch: api });
  assert.equal(api.completions(), b.count, 'the server replays the reservation');
  let log = [];
  for (const x of batches) log = (await dispatchBatch(x, { ...ctx(), priorLog: log, fetch: api })).log;
  const posts = api.posts();
  for (const x of batches) assert.equal((await dispatchBatch(x, { ...ctx({ attempt: 'run.2' }), priorLog: log, fetch: api })).outcome, 'duplicate');
  assert.equal(api.posts(), posts); assert.equal(api.completions(), total);
});

test('an interrupted batch is held, under the same or a rotated key; the other batches still run', async () => {
  const { batches } = planBatches(corpus(), PATHS), api = fakeApi({ loseResponse: 1, keys: [KEY, ROTATED] });
  const lost = await dispatchBatch(batches[0], { ...ctx(), fetch: api });              // billed, response lost
  assert.equal(lost.outcome, 'uncertain');
  const billed = api.completions();
  for (const key of [KEY, ROTATED])
    await assert.rejects(dispatchBatch(batches[0], { ...ctx({ attempt: 'run.2', key }), priorLog: lost.log, fetch: api }), e => e.code === 'reconcile_first');
  const other = await dispatchBatch(batches[1], { ...ctx({ attempt: 'run.2' }), priorLog: lost.log, fetch: api });
  assert.equal(other.outcome, 'delivered');
  assert.equal(api.completions(), billed + batches[1].count);
  // A runner lost after the intent upload, before the POST: also held.
  const cut = recordBatchIntent(batches[2], [], ctx()).entries;
  await assert.rejects(dispatchBatch(batches[2], { ...ctx({ attempt: 'run.2' }), priorLog: cut, fetch: api }), e => e.code === 'reconcile_first');
});

test('held corpus batches use the draft producer\'s reconciliation: delivered on the same key, unproven after rotation', async () => {
  const [b] = planBatches(corpus(), PATHS).batches, api = fakeApi({ loseResponse: 1 });
  const lost = await dispatchBatch(b, { ...ctx(), fetch: api });
  const rec = await reconcile(lost.log, b.dispatchId, { key: KEY, fetch: api, now: api.now() });
  assert.equal(rec.finding, 'delivered');
  assert.equal(rec.checkRecords.matches.length, b.count);
  api.rotate(KEY, ROTATED);
  const after = await reconcile(lost.log, b.dispatchId, { key: ROTATED, fetch: api, now: api.now() });
  assert.equal(after.finding, 'unproven');
  assert.throws(() => resolve(lost.log, { dispatchId: b.dispatchId, as: 'not_delivered', ownerId: WHO.id, by: { ...WHO, role: 'CAIO' }, reconciliation: after }), e => e.code === 'unproven');
});

test('refusals are not checked and may run again; 409, 5xx and incomplete results are uncertain', async () => {
  const [b] = planBatches(corpus(), PATHS).batches;
  for (const status of [400, 401, 413, 429]) {
    const first = await dispatchBatch(b, { ...ctx(), fetch: fakeApi({ status }) });
    assert.equal(first.outcome, 'refused');
    assert.equal((await dispatchBatch(b, { ...ctx({ attempt: 'run.2' }), priorLog: first.log, fetch: fakeApi() })).outcome, 'delivered', String(status));
  }
  for (const status of [409, 500, 503]) assert.equal((await dispatchBatch(b, { ...ctx(), fetch: fakeApi({ status }) })).outcome, 'uncertain');
  const ids = JSON.parse(b.body).cases.map(c => c.id);
  for (const rows of [ids.slice(1).map(id => ({ id, pass: true, findings: [] })), [...ids.slice(1), ids[1]].map(id => ({ id, pass: true, findings: [] })),
    ids.map(id => ({ id: id + 'x', pass: true, findings: [] }))])
    assert.equal((await dispatchBatch(b, { ...ctx(), fetch: fakeApi({ status: 200, body: { object: 'check.batch', results: rows } }) })).outcome, 'uncertain');
});

test('every log entry is labelled a corpus replay and carries the dispatcher, revisions and scope, never the key', async () => {
  const [b] = planBatches(corpus(), PATHS).batches;
  const { log } = await dispatchBatch(b, { ...ctx(), fetch: fakeApi() });
  for (const e of log) {
    assert.equal(e.source, 'corpus-replay'); assert.equal(e.kind, 'corpus-batch');
    assert.deepEqual(e.dispatcher, WHO); assert.equal(e.runnerRev, RUNNER); assert.equal(e.corpusRev, CORPUS);
    assert.equal(e.corpus.file, 'attacks/a.json'); assert.equal(e.corpus.count, 50);
    assert.ok(!JSON.stringify(e).includes(KEY));
  }
  assert.equal(log[0].keyScope, keyScope(KEY)); assert.equal(log[0].idempotencyKey, b.dispatchId);
  const d = log.at(-1);
  assert.equal(d.checked, 50); assert.equal(d.passed, 25); assert.deepEqual(d.changed, []);   // all expectations held
  assert.deepEqual(parseLog(formatLog(log)), log);
});

// ---- CLI: what the workflow runs
test('CLI: plan refuses an unexpected case count; intent/send check the planned ID', () => {
  const root = corpus(), cli = new URL('../corpus.mjs', import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), 'cli-'));
  let r = spawnSync('node', [cli, 'plan', '--root', root, '--paths', 'attacks,policies', '--expected-cases', '455'], { encoding: 'utf8' });
  assert.equal(r.status, 2); assert.match(r.stderr, /123 cases, not the expected 455/);
  r = spawnSync('node', [cli, 'plan', '--root', root, '--paths', 'attacks,policies', '--expected-cases', '123', '--matrix', join(dir, 'm.json')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /123 cases in 5 policy-matched paid requests/);
  const m = JSON.parse(readFileSync(join(dir, 'm.json'), 'utf8')).include;
  assert.deepEqual(m.map(x => x.count), [50, 50, 20, 2, 1]);
  const env = { ...process.env, CURBI_TEAM_DOGFOOD_KEY: KEY, CURBI_API: 'http://127.0.0.1:9' };
  const a = ['--root', root, '--paths', 'attacks,policies', '--index', '0', '--attempt', 'r.1', '--dispatcher-login', WHO.login,
    '--dispatcher-id', String(WHO.id), '--runner-rev', RUNNER, '--corpus-rev', CORPUS];
  r = spawnSync('node', [cli, 'intent', ...a, '--expect-id', m[1].dispatch_id, '--log-out', join(dir, 'x.jsonl')], { encoding: 'utf8', env });
  assert.equal(r.status, 2); assert.match(r.stderr, /^plan_changed:/);
  r = spawnSync('node', [cli, 'intent', ...a, '--expect-id', m[0].dispatch_id, '--log-out', join(dir, 'l.jsonl')], { encoding: 'utf8', env: { ...env, CURBI_TEAM_DOGFOOD_KEY: '' } });
  assert.equal(r.status, 2); assert.match(r.stderr, /^key:/);
  r = spawnSync('node', [cli, 'intent', ...a, '--expect-id', m[0].dispatch_id, '--log-out', join(dir, 'l.jsonl')], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /next=send/);
  r = spawnSync('node', [cli, 'send', ...a, '--expect-id', m[0].dispatch_id, '--log-in', join(dir, 'l.jsonl'), '--log-out', join(dir, 'l.jsonl')], { encoding: 'utf8', env });
  assert.equal(r.status, 4, r.stderr);                                                    // unreachable API: held
  assert.deepEqual(parseLog(readFileSync(join(dir, 'l.jsonl'), 'utf8')).map(e => e.state), ['submitted', 'uncertain']);
  r = spawnSync('node', [cli, 'intent', ...a, '--attempt', 'r.2', '--expect-id', m[0].dispatch_id, '--log-in', join(dir, 'l.jsonl'), '--log-out', join(dir, 'l2.jsonl')], { encoding: 'utf8', env });
  assert.equal(r.status, 2); assert.match(r.stderr, /^reconcile_first:/);
});
