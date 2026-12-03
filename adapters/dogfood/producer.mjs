#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 authenticated draft producer CLI. Normally run by .github/workflows/gate2-draft-producer.yml, not by hand.
//
//   id        --draft F --role R --author-id N [--policy P]                       print the stable dispatch ID
//   submit    --draft F --role R --author-login L --author-id N --consent given --producer-rev SHA
//             [--policy P] [--log-in prior.jsonl] --log-out new.jsonl [--dry-run] [--summary out.md]
//   reconcile --dispatch-id ID --log-in prior.jsonl                                 list candidate check records
//   resolve   --dispatch-id ID --as delivered|not_delivered --by WHO --evidence TEXT --log-in prior.jsonl --log-out new.jsonl
//
// --consent given records consent to CONSENT_TEXT (src/producer.mjs), the exact text the dispatch form shows.
// The key comes only from the CURBI_TEAM_DOGFOOD_KEY environment variable and is never printed.
// Exit: 0 delivered/duplicate/dry run/resolved, 1 delivered with findings, 3 refused, 4 uncertain (reconcile), 2 error.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { prepare, dispatch, parseLog, formatLog, resolve, reconcileCandidates, dispatchIdFor, renderDraft, CONSENT_SHA256,
  DispatchError } from './src/producer.mjs';

const [cmd, ...args] = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i]; if (!a.startsWith('--')) { console.error(`unexpected ${a}`); process.exit(2); }
  const k = a.slice(2); opt[k] = k === 'dry-run' ? true : args[++i];
}
const read = p => readFileSync(p, 'utf8');
const policy = () => JSON.parse(read(opt.policy ?? new URL('./team-policy.json', import.meta.url)));
const prior = () => (opt['log-in'] && existsSync(opt['log-in']) ? parseLog(read(opt['log-in'])) : []);
const key = process.env.CURBI_TEAM_DOGFOOD_KEY, api = process.env.CURBI_API ?? 'https://api.curbi.io';
const writeLog = entries => { if (!opt['log-out']) throw new DispatchError('usage', '--log-out is required'); writeFileSync(opt['log-out'], formatLog(entries)); };

try {
  if (cmd === 'id') {
    console.log(dispatchIdFor({ author: { id: Number(opt['author-id']), role: opt.role }, reply: renderDraft(read(opt.draft)), policy: policy() }));
  } else if (cmd === 'submit') {
    const sub = prepare({ draft: read(opt.draft), policy: policy(), producerRev: opt['producer-rev'],
      author: { login: opt['author-login'], id: Number(opt['author-id']), role: opt.role },
      consent: { given: opt.consent === 'given', textSha256: CONSENT_SHA256 } });
    const p = prior();
    const { outcome, result, entries } = await dispatch(sub, { key, priorLog: p, api, dryRun: opt['dry-run'] === true });
    writeLog([...p, ...entries]);
    const last = entries.at(-1);
    const lines = [`### Gate 2 draft check: ${outcome}`, '',
      `- Dispatch ID: \`${sub.dispatchId}\``, `- Author: ${sub.author.login} (id ${sub.author.id}), role ${sub.author.role}`,
      `- Consent: given to text sha256 \`${sub.consent.textSha256}\``, `- Producer: curbi-check \`${sub.producerRev}\``,
      `- Draft sha256 \`${sub.draftSha256}\`, checked text ${sub.reply.length} chars, policy sha256 \`${sub.policySha256}\``];
    if (outcome === 'delivered') lines.push(`- Result: ${result.pass ? 'pass' : 'findings'} ${result.findings.map(f => `\`${f.rule}\` "${f.text}"`).join(', ')}`);
    if (last.httpStatus) lines.push(`- HTTP ${last.httpStatus}${last.errorType ? ` (${last.errorType})` : ''}`);
    if (outcome === 'uncertain') lines.push('- Delivery unknown. Do not re-dispatch: reconcile this dispatch ID first.');
    lines.push('', 'Unsigned. Not a PAP receipt. The record is caller-supplied.');
    const md = lines.join('\n'); console.log(md); if (opt.summary) writeFileSync(opt.summary, md + '\n');
    process.exit({ delivered: result?.pass === false ? 1 : 0, duplicate: 0, dry_run: 0, refused: 3, uncertain: 4 }[outcome]);
  } else if (cmd === 'reconcile') {
    console.log(JSON.stringify(await reconcileCandidates(prior(), opt['dispatch-id'], { key, api }), null, 2));
  } else if (cmd === 'resolve') {
    const p = prior(); writeLog([...p, resolve(p, { dispatchId: opt['dispatch-id'], as: opt.as, by: opt.by, evidence: opt.evidence })]);
    console.log(`resolved ${opt['dispatch-id']} as ${opt.as}`);
  } else throw new DispatchError('usage', 'command must be id, submit, reconcile or resolve');
} catch (e) {
  console.error(e instanceof DispatchError ? `${e.code}: ${e.message}` : e.message);
  process.exit(2);
}
