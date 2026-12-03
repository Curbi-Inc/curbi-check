#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 paid corpus runner CLI. Run by .github/workflows/gate2-corpus-runner.yml, not by hand.
//
// Common: --root DIR --paths a,b (corpus directories, relative to --root)
//   plan    [--expected-cases N] [--matrix out.json]       list the policy-matched batches; refuses if the total
//                                                           differs from N, before anything is sent
//   intent  --index I --expect-id DSP --attempt A --dispatcher-login L --dispatcher-id N --runner-rev SHA
//           --corpus-rev SHA [--log-in prior.jsonl] --log-out log.jsonl            prints next=send|skip
//   send    (same as intent) --log-in log.jsonl --log-out log.jsonl [--summary out.md]
// The key comes only from CURBI_TEAM_DOGFOOD_KEY and is never printed.
// Exit: 0 delivered / skipped / planned, 3 refused (not checked), 4 uncertain (held), 2 error (nothing sent).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { planBatches, recordBatchIntent, sendBatch } from './src/corpus.mjs';
import { parseLog, formatLog, DispatchError } from './src/producer.mjs';

const [cmd, ...args] = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i]; if (!a.startsWith('--')) { console.error(`unexpected ${a}`); process.exit(2); }
  opt[a.slice(2)] = args[++i];
}
const key = process.env.CURBI_TEAM_DOGFOOD_KEY, api = process.env.CURBI_API ?? 'https://api.curbi.io';
const plan = () => planBatches(opt.root ?? '.', String(opt.paths ?? '').split(',').map(s => s.trim()).filter(Boolean));
const logIn = () => (opt['log-in'] && existsSync(opt['log-in']) ? parseLog(readFileSync(opt['log-in'], 'utf8')) : []);
const writeLog = entries => { if (!opt['log-out']) throw new DispatchError('usage', '--log-out is required'); writeFileSync(opt['log-out'], formatLog(entries)); };
function selected() {
  const { batches } = plan(), b = batches[Number(opt.index)];
  if (!b || !Number.isInteger(Number(opt.index))) throw new DispatchError('usage', `no batch ${opt.index}`);
  if (b.dispatchId !== opt['expect-id']) throw new DispatchError('plan_changed', `batch ${opt.index} is ${b.dispatchId}, not the planned ${opt['expect-id']}; nothing is sent`);
  return b;
}
const ctx = () => ({ attempt: opt.attempt, key, dispatcher: { login: opt['dispatcher-login'], id: Number(opt['dispatcher-id']) },
  runnerRev: opt['runner-rev'], corpusRev: opt['corpus-rev'] });

try {
  if (cmd === 'plan') {
    const { batches, total } = plan();
    if (opt['expected-cases'] !== undefined && total !== Number(opt['expected-cases']))
      throw new DispatchError('plan', `the corpus has ${total} cases, not the expected ${opt['expected-cases']}; nothing is sent`);
    const include = batches.map(b => ({ index: b.index, dispatch_id: b.dispatchId, file: b.file, batch: b.batchIndex, count: b.count }));
    if (opt.matrix) writeFileSync(opt.matrix, JSON.stringify({ include }));
    console.log(`plan: ${total} cases in ${batches.length} policy-matched paid requests`);
    for (const b of include) console.log(`  ${b.index}\t${b.dispatch_id}\t${b.count}\t${b.file}#${b.batch}`);
  } else if (cmd === 'intent') {
    const b = selected(), prior = logIn(), { next, entries } = recordBatchIntent(b, prior, ctx());
    writeLog([...prior, ...entries]);
    console.log(`next=${next}`);
  } else if (cmd === 'send') {
    const b = selected(), log = logIn(), { outcome, entries } = await sendBatch(b, log, { ...ctx(), api });
    writeLog([...log, ...entries]);
    const e = entries.at(-1);
    const md = [`### Gate 2 corpus batch ${b.index}: ${outcome}`, '', `- Dispatch ID (Idempotency-Key): \`${b.dispatchId}\``,
      `- Suite: \`${b.file}\` batch ${b.batchIndex}, ${b.count} cases, request sha256 \`${b.requestSha256}\``,
      ...(e.httpStatus ? [`- HTTP ${e.httpStatus}${e.errorType ? ` (${e.errorType})` : ''}`] : []),
      ...(outcome === 'delivered' ? [`- Checked ${e.checked}, passed ${e.passed}, verdict changed vs suite: ${e.changed.length ? e.changed.join(', ') : 'none'}`] : []),
      ...(outcome === 'uncertain' ? ['- Delivery unknown: this batch is held until reconciled (gate2-draft-check, mode reconcile/resolve).'] : []),
      '', 'Source: corpus replay paid by the team key; not customer usage. Unsigned, not a PAP receipt.'].join('\n');
    console.log(md); if (opt.summary) writeFileSync(opt.summary, md + '\n');
    process.exit({ delivered: 0, refused: 3, uncertain: 4 }[outcome]);
  } else throw new DispatchError('usage', 'command must be plan, intent or send');
} catch (e) {
  console.error(e instanceof DispatchError ? `${e.code}: ${e.message}` : e.message);
  process.exit(2);
}
