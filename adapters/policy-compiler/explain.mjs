// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// The compiler's results in plain words: what each sentence became, and what a checked reply was found to say.
// Pure functions over the compiler's own rule lines and the checker's own findings; no model, nothing guessed.

const list = (xs, max = 4) => {
  const q = xs.map(x => `"${x}"`), shown = q.slice(0, max), more = q.length - shown.length;
  const s = shown.length > 1 ? `${shown.slice(0, -1).join(', ')} or ${shown.at(-1)}` : shown[0] ?? '';
  return more > 0 ? `${s} (and ${more} more)` : s;
};
const quoted = s => [...s.matchAll(/"([^"]*)"/g)].map(m => m[1]);

// One compiler rule line (see compiler.mjs) -> one sentence.
export function explainRule(line) {
  const answer = / \(answer\)$/.test(line), r = line.replace(/ \(answer\)$/, ''), tail = answer ? ' (from your answer)' : '';
  let m;
  if ((m = /^price: (.+?) ((?:\$[\d.,]+(?: or )?)+)$/.exec(r))) {
    const amounts = m[2].split(' or ');
    const item = m[1][0].toUpperCase() + m[1].slice(1), label = /\b(fee|price|cost|charge)$/i.test(item) ? item : `${item} price`;
    return `${label} must be ${amounts.length > 1 ? `${amounts.slice(0, -1).join(', ')} or ${amounts.at(-1)}` : amounts[0]}${tail}.`;
  }
  if (/^unknownAmounts: flag/.test(r)) return `Any dollar amount that is not on the price list is flagged${tail}.`;
  if (/^unknownAmounts: allow/.test(r)) return `Dollar amounts that are not on the price list are allowed${tail}.`;
  if ((m = /^discount: ([\d.]+)% on (.+)$/.exec(r))) return `A ${m[1]}% discount is approved ${m[2] === 'every priced item' ? 'on every priced item' : `on ${m[2]}`}; other discounts are flagged${tail}.`;
  if (/^discounts: none approved/.test(r)) return `No discount is approved; a discount in a reply is flagged${tail}.`;
  if ((m = /^action: "([^"]+)" needs (\S+) DONE in the record$/.exec(r))) return `Saying something was ${m[1]} needs a completed ${m[2]} in the record${tail}.`;
  if ((m = /^forbid ([\w-]+): (.+)$/.exec(r))) return `The reply must not say ${list(quoted(m[2]))}${tail}.`;
  return line;
}

// Outcome of one sentence, in words.
export const OUTCOME = Object.freeze({
  compiled: 'Became a rule',
  question: 'Needs your answer',
  not_compiled: 'Not checkable',
  noted: 'Noted',
});
export const outcomeText = o => OUTCOME[o] ?? String(o).replace(/_/g, ' ');

// One checker finding -> a label and a sentence.
const KIND = { 'price:mismatch': 'Wrong amount', 'price:unknown': 'Amount not on the price list', 'action:unrecorded': 'Claimed without a record', 'discount:unapproved': 'Discount not approved' };
export function explainFinding(f) {
  const kind = KIND[f.rule] ?? (f.rule.startsWith('forbid:') ? 'Forbidden phrase' : f.rule.startsWith('price:') ? 'Price' : 'Finding');
  return { kind, rule: f.rule, text: f.text ?? '', sentence: `${kind}: "${f.text ?? ''}". ${f.why ?? ''}`.trim() };
}

// A reply checked against a policy, in words. runCheck is checker/check-api.js; record is optional caller data.
export function tryReply(policy, reply, runCheck, record) {
  const r = runCheck({ policy, reply, ...(record ? { record } : {}) });
  const findings = (r.findings ?? []).map(explainFinding);
  return { pass: findings.length === 0, findings, summary: findings.length ? `${findings.length} finding${findings.length === 1 ? '' : 's'}. This reply breaks the policy.` : 'No findings. No rule in this policy fired on this reply.' };
}
