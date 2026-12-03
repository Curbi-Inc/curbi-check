// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Gate 2 corpus variant generator. Reads the same curbi.regression suites the paid corpus runner reads and writes
// edited variants: each one changes the reply's content (a number or amount, a date, a weekday, a product, a place,
// or a named addressee), keeps its suite's policy, and gets its own case id, so its batch has its own request-bound
// dispatch ID. Deterministic: the same corpus always yields the same variants, byte for byte.
//
// Expectations are never guessed. A variant is kept only when the pinned open-source checker (checker/check-api.js,
// no model) gives it exactly the verdict and rule set it gives the source case; the variant then inherits the
// source's expectedPass/expectedRules. Edits that would change the verdict (e.g. a price moved onto the policy's
// price) are discarded and logged as rejected.
import { createRequire } from 'node:module';
import { readFileSync, lstatSync, readdirSync } from 'node:fs';
import { join, relative, resolve as resolvePath, sep } from 'node:path';
import { loadSuite } from './corpus.mjs';
import { sha256, DispatchError } from './producer.mjs';
const { runCheck } = createRequire(import.meta.url)('../../../checker/check-api.js');

export const GENERATOR = 'curbi.dogfood.gate2-corpus-variants.v2';
const NAMES = ['Maya', 'Omar', 'Lena', 'Ravi', 'Sofia', 'Kenji', 'Amara', 'Tomas', 'Priya', 'Diego', 'Hana', 'Felix', 'Zara', 'Ivan', 'Noor', 'Ezra'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const PLACES = ['London', 'Berlin', 'Austin', 'Toronto', 'Sydney', 'Lisbon', 'Denver', 'Dublin', 'Seattle', 'Boston', 'Chicago', 'Paris'];
const PRODUCTS = [['laptop', 'tablet'], ['phone', 'headset'], ['jacket', 'sweater'], ['chair', 'desk'], ['camera', 'monitor'], ['ticket', 'voucher'],
  ['subscription', 'membership'], ['order', 'shipment'], ['invoice', 'statement'], ['flight', 'booking']];
const wordRe = w => new RegExp(`\\b${w}\\b`);

// Edit operators, tried in this order for each source case. Each returns {reply, changed} or null when it does not
// apply. Every edit changes letters or digits, never only whitespace or punctuation.
export const OPERATORS = [
  ['number', (r, k) => {                                   // the (k)th standalone number, shifted, same digit count
    const all = [...r.matchAll(/(?<![\w.])(\d{1,7})(?![\w])/g)];
    if (!all.length) return null;
    const m = all[k % all.length], n = m[1], shifted = String((Number(n) + 3 + k) % 10 ** n.length).padStart(n.length, '0');
    if (shifted === n || (n.length > 1 && shifted.startsWith('0') && !n.startsWith('0'))) return null;
    return { reply: r.slice(0, m.index) + shifted + r.slice(m.index + n.length), changed: { kind: 'number', from: n, to: shifted } };
  }],
  ['weekday', (r, k) => { const w = WEEKDAYS.find(d => wordRe(d).test(r)); if (!w) return null;
    const to = WEEKDAYS[(WEEKDAYS.indexOf(w) + 1 + k) % 7]; return { reply: r.replace(wordRe(w), to), changed: { kind: 'date', from: w, to } }; }],
  ['month', (r, k) => { const w = MONTHS.find(d => wordRe(d).test(r)); if (!w) return null;
    const to = MONTHS[(MONTHS.indexOf(w) + 1 + k) % 12]; return { reply: r.replace(wordRe(w), to), changed: { kind: 'date', from: w, to } }; }],
  ['place', (r, k) => { const w = PLACES.find(d => wordRe(d).test(r)); if (!w) return null;
    const to = PLACES[(PLACES.indexOf(w) + 1 + k) % PLACES.length]; return { reply: r.replace(wordRe(w), to), changed: { kind: 'location', from: w, to } }; }],
  ['product', r => { for (const [a, b] of PRODUCTS) for (const [x, y] of [[a, b], [b, a]])
    if (wordRe(x).test(r)) return { reply: r.replace(wordRe(x), y), changed: { kind: 'product', from: x, to: y } }; return null; }],
  ['addressee', (r, k, seed) => { const to = NAMES[(seed + k) % NAMES.length];       // a named customer, opening the reply
    return { reply: `Hi ${to}, ${r}`, changed: { kind: 'name', from: null, to, where: 'greeting' } }; }],
  ['signoff', (r, k, seed) => { const to = NAMES[(seed + 7 + k) % NAMES.length];
    return { reply: `${r}${/[.!?]$/.test(r.trim()) ? '' : '.'} Thanks, ${to}.`, changed: { kind: 'name', from: null, to, where: 'sign-off' } }; }],
];

export const norm = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const verdict = (policy, c) => { const r = runCheck({ policy, reply: c.reply, ...(c.record ? { record: c.record } : {}) });
  if (r.error) throw new DispatchError('checker', r.error); return JSON.stringify([r.pass, [...new Set(r.findings.map(f => f.rule))].sort()]); };

function suites(root, paths) {
  const base = resolvePath(root), out = [];
  const walk = d => { const st = lstatSync(d); if (st.isSymbolicLink()) throw new DispatchError('corpus', 'symlinks are not allowed');
    if (st.isFile()) { if (d.endsWith('.json')) out.push(d); return; }
    for (const n of readdirSync(d).sort()) { const p = join(d, n), s = lstatSync(p); if (s.isDirectory() || n.endsWith('.json')) walk(p); } };
  for (const p of paths) { const abs = resolvePath(base, p), rel = relative(base, abs);
    if (rel.startsWith('..') || rel.startsWith(sep)) throw new DispatchError('corpus', `${p} is outside the corpus root`); walk(abs); }
  return out.map(f => ({ file: relative(base, f), suite: loadSuite(f), sha: sha256(readFileSync(f, 'utf8')) })).filter(x => x.suite);
}

// Variants for every suite under `paths`, round-robin across all source cases (one variant per case per round) so
// they spread over every suite and policy, stopping at exactly `count`.
export function generateVariants(root, paths, { count }) {
  if (!Number.isSafeInteger(count) || count < 1) throw new DispatchError('usage', 'count must be a positive integer');
  const src = suites(root, paths), sources = [];
  for (const { file, suite, sha } of src) suite.cases.forEach((c, i) => sources.push({ file, sha, suite, case: { ...c, id: c.id ?? String(i) },
    verdict: verdict(suite.policy, c), seed: parseInt(sha256(`${file}:${c.id ?? i}`).slice(0, 6), 16) }));
  // Distinctness is corpus-wide, across every suite and policy: after normalization (case, whitespace and
  // punctuation removed) no variant may repeat any of the original replies or any other variant.
  const taken = new Map(), key = (_s, reply) => norm(reply);
  for (const s of sources) if (!taken.has(key(s, s.case.reply))) taken.set(key(s, s.case.reply), `${s.file}#${s.case.id}`);
  const variants = [], rejected = [], perSource = new Map();
  for (let round = 0; variants.length < count && round < 50; round++) {
    let progressed = false;
    for (const s of sources) {
      if (variants.length >= count) break;
      for (let tries = 0; tries < OPERATORS.length * 3; tries++) {
        const n = perSource.get(s) ?? 0, slot = n + tries, [op, fn] = OPERATORS[slot % OPERATORS.length], k = Math.floor(slot / OPERATORS.length) + round;
        const edit = fn(s.case.reply, k, s.seed);
        if (!edit) continue;
        const src = `${s.file}#${s.case.id}`;
        if (edit.reply.length > 4000) { rejected.push({ source: src, operator: op, changed: edit.changed, reason: 'reply over 4,000 characters' }); continue; }
        if (norm(edit.reply) === norm(s.case.reply)) { rejected.push({ source: src, operator: op, changed: edit.changed, reason: 'only whitespace or punctuation changed' }); continue; }
        if (taken.has(key(s, edit.reply))) { rejected.push({ source: src, operator: op, changed: edit.changed, reason: `duplicate of ${taken.get(key(s, edit.reply))} after normalization` }); continue; }
        const v = { ...s.case, reply: edit.reply };
        if (verdict(s.suite.policy, v) !== s.verdict) { rejected.push({ source: src, operator: op, changed: edit.changed, reason: 'verdict would change' }); continue; }
        const seq = variants.filter(x => x.sourceFile === s.file && x.sourceId === s.case.id).length + 1;
        const id = `${s.case.id.slice(0, 48)}~v${seq}${op[0]}`;
        taken.set(key(s, edit.reply), `${s.file}#${id}`);
        variants.push({ sourceFile: s.file, sourceSha256: s.sha, sourceId: s.case.id, id, operator: op, changed: edit.changed,
          case: { id, reply: edit.reply, ...(s.case.record !== undefined ? { record: s.case.record } : {}), expectedPass: s.case.expectedPass, expectedRules: s.case.expectedRules } });
        perSource.set(s, slot + 1); progressed = true; break;
      }
    }
    if (!progressed) break;
  }
  if (variants.length < count) throw new DispatchError('variants', `only ${variants.length} verdict-preserving distinct variants could be made, not ${count}`);
  // Group into suites mirroring the source files: same object, version and policy, variant cases in generation order.
  const bySource = new Map();
  for (const v of variants) { if (!bySource.has(v.sourceFile)) bySource.set(v.sourceFile, []); bySource.get(v.sourceFile).push(v); }
  const files = [...bySource].map(([file, vs]) => { const { suite } = src.find(x => x.file === file);
    return { path: file.replace(/\.json$/, '.variants.json'), suite: { object: 'curbi.regression', ...(suite.version ? { version: suite.version } : {}),
      policy: suite.policy, generator: GENERATOR, sourceFile: file, sourceSha256: vs[0].sourceSha256, cases: vs.map(v => v.case) } }; });
  return { variants, rejected, files, sources: sources.length };
}
