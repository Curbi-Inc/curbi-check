#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Curbi policy compiler CLI. Offline: compiles a description or a draft, validates it with validate_policy, the
// published schema and example replies, and writes the policy only when it is valid.
//
//   node adapters/policy-compiler/cli.mjs "Never promise a refund without checking Stripe."
//   node adapters/policy-compiler/cli.mjs --file description.txt [--answer s2-action=refunded] [--out policy.json] [--json]
// Exit: 0 compiled, 1 compiled with flags or open questions, 2 rejected (no policy written).
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { compileAndValidate } from './validate.mjs';
import { NEXT_STEPS } from './compiler.mjs';
const { runCheck } = createRequire(import.meta.url)('../../checker/check-api.js');
const schema = JSON.parse(readFileSync(new URL('../../schemas/policy.v1.schema.json', import.meta.url), 'utf8'));

const args = process.argv.slice(2), opt = { answers: {} }, rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--file') opt.file = args[++i]; else if (a === '--out') opt.out = args[++i]; else if (a === '--json') opt.json = true;
  else if (a === '--name') opt.name = args[++i];
  else if (a === '--answer') { const [k, ...v] = String(args[++i]).split('='); opt.answers[k] = v.join('='); }
  else rest.push(a);
}
const input = opt.file ? readFileSync(opt.file === '-' ? 0 : opt.file, 'utf8') : rest.join(' ');
const r = await compileAndValidate(input, { runCheck, schema, answers: opt.answers, name: opt.name });
if (r.policy && opt.out) writeFileSync(opt.out, JSON.stringify(r.policy, null, 2) + '\n');
if (opt.json) console.log(JSON.stringify(r, null, 2));
else {
  console.log(`status: ${r.status}`);
  for (const s of r.statements) console.log(`  [${s.outcome}] ${s.statement}${s.rules.length ? '\n      -> ' + s.rules.join('\n      -> ') : ''}`);
  for (const q of r.questions) console.log(`  question ${q.id}: ${q.ask}${q.options.length ? ` (answer with --answer ${q.id}=<${q.options.slice(0, 4).join('|')}|...>)` : ` (answer with --answer ${q.id}="...")`}`);
  for (const f of r.flags) console.log(`  flag ${f.code}: ${f.message}`);
  for (const n of r.notes) console.log(`  note: ${n.message}`);
  if (r.validation) { const v = r.validation, ok = v.examples.filter(e => e.ok).length;
    console.log(`validate_policy: ${v.validatePolicy.valid ? 'valid' : 'invalid'}, ${v.validatePolicy.errors.length} errors, ${v.validatePolicy.warnings.length} warnings; schema: ${v.schema.valid ? 'valid' : v.schema.errors.join('; ')}; example replies: ${ok} of ${v.examples.length} as expected`); }
  if (r.policy) { console.log(opt.out ? `policy written to ${opt.out}` : JSON.stringify(r.policy, null, 2));
    console.log('\nNext steps:'); for (const n of NEXT_STEPS) console.log(`  ${n.label}: ${n.text}${n.command ? `\n    ${n.command}` : ''}\n    ${n.url}`); }
}
process.exit(r.status === 'compiled' ? 0 : r.status === 'rejected' ? 2 : 1);
