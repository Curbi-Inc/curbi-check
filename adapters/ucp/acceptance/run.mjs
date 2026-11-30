#!/usr/bin/env node
// Runs the pinned UCP acceptance target offline: node adapters/ucp/acceptance/run.mjs  (exit 0 = all match)
import { readFileSync } from 'node:fs';
import * as ucp from '../src/ucp.mjs';
const corpus = JSON.parse(readFileSync(new URL('./acceptance.json', import.meta.url), 'utf8'));
let bad = 0;
for (const c of corpus.cases) {
  const r = ucp[c.fn](c.input), rules = r.findings.map(f => f.rule);
  const ok = r.pass === c.expectedPass && JSON.stringify(rules) === JSON.stringify(c.expectedRules);
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.id}  pass=${r.pass} ${rules.join(',')}`);
}
console.log(`${corpus.cases.length - bad}/${corpus.cases.length} match`);
process.exit(bad ? 1 : 0);
