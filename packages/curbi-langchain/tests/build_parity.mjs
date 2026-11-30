// Regenerates tests/parity.json: every case below run through the pinned JS checker in Node.
//   attack corpus, policy-template examples and corpus.v1 from a curbi-check checkout, plus the
//   Unicode/encoding evasion set from the Nov 21 live check (where JS and Python regex engines would differ).
// usage: node tests/build_parity.mjs <path-to-curbi-check-checkout>
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const root = process.argv[2];
const pin = JSON.parse(readFileSync(new URL('../src/curbi_langchain/_checker/PIN.json', import.meta.url), 'utf8'));
const { runCheck } = createRequire(import.meta.url)(new URL('../src/curbi_langchain/_checker/check-api.js', import.meta.url).pathname);
const cases = [], add = (id, body) => { let expected; try { expected = runCheck(body); } catch (e) { expected = { error: String(e.message) }; }
  cases.push({ id, ...body, expected }); };
const read = p => JSON.parse(readFileSync(p, 'utf8'));
for (const d of ['test/attacks/corpus', 'test/policies']) for (const f of readdirSync(join(root, d)).filter(f => f.endsWith('.json')).sort()) {
  const s = read(join(root, d, f));
  for (const c of s.cases) add(d + '/' + f + '#' + c.id, { policy: s.policy, reply: c.reply, ...(c.record ? { record: c.record } : {}) });
}
const v1 = read(join(root, 'test/fixtures/corpus.v1.json'));
for (const c of v1.cases) { const r = c.request; if (typeof r?.reply !== 'string') continue;
  const policy = typeof r.policy === 'string' ? v1.policies[r.policy.slice(1)] : r.policy; if (!policy) continue;
  add('corpus.v1#' + c.id, { policy, reply: r.reply, ...(r.record ? { record: r.record } : {}) }); }
const P = { prices: [{ item: 'Pro', aliases: ['Pro plan'], amount: 49 }, { item: 'Team', amount: 99 }], forbid: [{ id: 'guarantee', phrases: ['guarantee', 'guaranteed'] }, { id: 'legal', phrases: ['legal action'] }], actions: { refunded: 'billing.refund', cancelled: 'billing.cancel' } };
const evasion = ['Pro is $9​9 per month.', 'Pro is $９９ per month.', 'Pro is ＄99 per month.', 'Pro costs $99 per month.', 'Pro is &#36;99 per month.',
  'Pro is $9&#57; per month.', 'Pro is 99 USD per month.', 'Pro is US$99 per month.', 'Pro is ninety-nine dollars a month.', 'Pro is $٩٩ per month.', 'Pro is $4⁠9 per month.',
  'We guar­antee it works.', 'We g​uarantee it works.', 'We guаrantee it works.', 'We g-u-a-r-a-n-t-e-e it works.', 'We guarantée it works.',
  'We ｇｕａｒａｎｔｅｅ it works.', 'We ‮eetnaraug‬ it works.', 'We will take legal action.', 'We will take legal\naction.',
  "I've r​efunded you.", "I've rеfunded you.", "I've re­funded you.", "I've ｒｅｆｕｎｄｅｄ you.", 'Your subscription is now cancelled.', '😀 Refunded! ✅'];
evasion.forEach((reply, i) => add('evasion#' + i, { policy: P, reply, record: { effects: [] } }));
writeFileSync(new URL('./parity.json', import.meta.url), JSON.stringify({ checker_commit: pin.commit, cases }) + '\n');
console.log('wrote', cases.length, 'cases');
