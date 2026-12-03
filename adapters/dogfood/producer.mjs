#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 authenticated draft producer CLI. Run by .github/workflows/gate2-draft-producer.yml, not by hand.
//
// Draft commands share: --draft F --role R --author-login L --author-id N --consent given --producer-rev SHA [--policy P]
//   id      --draft F --role R --author-id N [--policy P]                        print the stable dispatch ID
//   intent  <draft args> --attempt A [--log-in prior.jsonl] --log-out log.jsonl [--dry-run]
//           record the decision before any request; prints next=send|skip|dry_run
//   send    <draft args> --attempt A --log-in log.jsonl --log-out log.jsonl [--summary out.md]
//           send the one check; refuses unless log.jsonl already holds this attempt's intent
//   submit  <draft args> --attempt A [--log-in prior.jsonl] --log-out log.jsonl   intent, written to --log-out, then send
//   reconcile --dispatch-id ID --log-in log.jsonl          evidence from the intent's ORIGINAL billing scope only
//   resolve --dispatch-id ID --as delivered|not_delivered --by-login L --by-id N --role CAIO --owner-id N
//           [--evidence TEXT] --log-in log.jsonl --log-out log.jsonl
//           not_delivered reconciles first and is refused unless the original scope proves non-delivery
//
// --consent given records consent to CONSENT_TEXT (src/producer.mjs), the exact text the dispatch form shows.
// The key comes only from the CURBI_TEAM_DOGFOOD_KEY environment variable and is never printed.
// Exit: 0 delivered (pass) / skipped duplicate / dry run / intent recorded / resolved, 1 delivered with findings,
// 3 refused (not checked), 4 uncertain (owner reconciles before any re-send), 2 error (nothing sent).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { prepare, recordIntent, send, parseLog, formatLog, resolve, reconcile, dispatchIdFor, renderDraft, CONSENT_SHA256,
  DispatchError } from './src/producer.mjs';

const [cmd, ...args] = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i]; if (!a.startsWith('--')) { console.error(`unexpected ${a}`); process.exit(2); }
  const k = a.slice(2); opt[k] = k === 'dry-run' ? true : args[++i];
}
const read = p => readFileSync(p, 'utf8');
const policy = () => JSON.parse(read(opt.policy ?? new URL('./team-policy.json', import.meta.url)));
const logIn = () => (opt['log-in'] && existsSync(opt['log-in']) ? parseLog(read(opt['log-in'])) : []);
const key = process.env.CURBI_TEAM_DOGFOOD_KEY, api = process.env.CURBI_API ?? 'https://api.curbi.io';
const writeLog = entries => { if (!opt['log-out']) throw new DispatchError('usage', '--log-out is required'); writeFileSync(opt['log-out'], formatLog(entries)); };
const sub = () => prepare({ draft: read(opt.draft), policy: policy(), producerRev: opt['producer-rev'],
  author: { login: opt['author-login'], id: Number(opt['author-id']), role: opt.role },
  consent: { given: opt.consent === 'given', textSha256: CONSENT_SHA256 } });

function report(s, outcome, result, last) {
  const lines = [`### Gate 2 draft check: ${outcome}`, '',
    `- Dispatch ID (Idempotency-Key and case id): \`${s.dispatchId}\``,
    `- Author: ${s.author.login} (GitHub id ${s.author.id}), role ${s.author.role}`,
    `- Consent: given to text sha256 \`${s.consent.textSha256}\``, `- Producer: curbi-check \`${s.producerRev}\``,
    `- Request sha256 \`${s.requestSha256}\`, operation \`${s.operationId}\``,
    `- Draft sha256 \`${s.draftSha256}\`, checked text ${s.reply.length} chars, policy sha256 \`${s.policySha256}\``];
  if (result) lines.push(`- Result: ${result.pass ? 'pass' : 'findings'} ${result.findings.map(f => `\`${f.rule}\` "${f.text}"`).join(', ')}`);
  if (last?.httpStatus) lines.push(`- HTTP ${last.httpStatus}${last.errorType ? ` (${last.errorType})` : ''}`);
  if (outcome === 'uncertain') lines.push('- Delivery unknown. It will not be sent again until the owner reconciles this dispatch ID.');
  lines.push('', 'Unsigned. Not a PAP receipt. The record is caller-supplied.');
  const md = lines.join('\n'); console.log(md); if (opt.summary) writeFileSync(opt.summary, md + '\n');
}
const exitFor = (outcome, result) => ({ delivered: result?.pass === false ? 1 : 0, refused: 3, uncertain: 4 }[outcome] ?? 0);

try {
  if (cmd === 'id') {
    console.log(dispatchIdFor({ author: { id: Number(opt['author-id']), role: opt.role }, reply: renderDraft(read(opt.draft)), policy: policy() }));
  } else if (cmd === 'intent') {
    const s = sub(), prior = logIn(), { next, entries } = recordIntent(s, prior, { attempt: opt.attempt, key, dryRun: opt['dry-run'] === true });
    writeLog([...prior, ...entries]);
    console.log(`next=${next}`);
  } else if (cmd === 'send' || cmd === 'submit') {
    const s = sub(); let log = logIn();
    if (cmd === 'submit') {
      const { next, entries } = recordIntent(s, log, { attempt: opt.attempt, key });
      log = [...log, ...entries]; writeLog(log);          // the intent is on disk before the request
      if (next === 'skip') { report(s, 'duplicate'); process.exit(0); }
    }
    const { outcome, result, entries } = await send(s, log, { attempt: opt.attempt, key, api });
    writeLog([...log, ...entries]);
    report(s, outcome, result, entries.at(-1));
    process.exit(exitFor(outcome, result));
  } else if (cmd === 'reconcile') {
    console.log(JSON.stringify(await reconcile(logIn(), opt['dispatch-id'], { key, api }), null, 2));
  } else if (cmd === 'resolve') {
    const prior = logIn();
    // not_delivered: the billing evidence is read here, now, from the original scope. It is never taken as input.
    const reconciliation = opt.as === 'not_delivered' ? await reconcile(prior, opt['dispatch-id'], { key, api }) : undefined;
    if (reconciliation) console.log(JSON.stringify(reconciliation, null, 2));
    writeLog([...prior, resolve(prior, { dispatchId: opt['dispatch-id'], as: opt.as, evidence: opt.evidence, ownerId: Number(opt['owner-id']),
      by: { login: opt['by-login'], id: Number(opt['by-id']), role: opt.role }, reconciliation })]);
    console.log(`resolved ${opt['dispatch-id']} as ${opt.as}`);
  } else throw new DispatchError('usage', 'command must be id, intent, send, submit, reconcile or resolve');
} catch (e) {
  console.error(e instanceof DispatchError ? `${e.code}: ${e.message}` : e.message);
  process.exit(2);
}
