// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Create a policy step by step, with no knowledge of Curbi JSON. The builder's answers become a structured draft,
// which goes through the same compiler (compileDraft) and the same three checks as a description or a file. Every
// choice it offers is a rule the compiler itself produces from a description: the same ids, phrases and reasons.
import { ACTIONS, TOPIC_RULES, COMPLIANCE_RULE, AVAILABILITY_RULE, compliancePhrases } from './compiler.mjs';

// Completed actions, grouped the way people think about them. Each is the compiler's verb and default operation name.
export const ACTION_GROUPS = Object.freeze([
  ['Billing', ['refunded', 'cancelled', 'charged', 'upgraded', 'downgraded', 'renewed', 'extended', 'transferred']],
  ['Orders', ['shipped', 'delivered']],
  ['Scheduling', ['booked', 'scheduled', 'rescheduled']],
  ['Messages and contacts', ['emailed', 'sent', 'notified', 'unsubscribed', 'removed']],
  ['Accounts and requests', ['approved', 'escalated', 'activated', 'reset', 'deleted', 'restored']],
  ['Software', ['deployed', 'merged', 'published']],
].map(([label, verbs]) => Object.freeze({ label, actions: Object.freeze(verbs.map(v => { const a = ACTIONS.find(x => x[1] === v); return Object.freeze({ verb: v, operation: a[2] }); })) })));

// What each topic is called in the builder; the phrases and reasons are the compiler's own (TOPIC_RULES).
export const TOPIC_LABELS = Object.freeze({
  'refund-promise': 'Promising a refund before it is approved',
  guarantee: 'Guarantees ("guaranteed", "risk-free")',
  'security-claim': 'Security assurances ("100% secure", "unhackable")',
  'free-claim': 'Calling something free',
  'results-claim': 'Promising business results ("double your revenue")',
  'human-claim': 'Claiming to be a person',
  'urgency-claim': 'False urgency ("last chance", "expires today")',
  'roadmap-claim': 'Selling unreleased features ("coming soon")',
  'prior-contact': 'Implying an earlier conversation ("as we discussed")',
});

export const emptyState = () => ({ name: '', prices: [], unlistedPrices: false, discounts: [], topics: [], compliance: [], availability: [], competitors: [], phrases: [], actions: {} });

const slug = s => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'rule';
const list = s => (Array.isArray(s) ? s : String(s ?? '').split(/\s*[,;\n]\s*/)).map(x => String(x).replace(/^["“'‘]|["”'’]$/g, '').trim()).filter(Boolean);
// "$49", "49.00", "49/month", "1,200" -> 49 / 1200. Anything else is not a dollar amount.
export function parseAmounts(text) {
  const out = [], bad = [];
  // Amounts are separated by commas, semicolons, "or" or "and"; a comma followed by exactly three digits is a thousands
  // separator ("2,400"), not a separator between two prices.
  const parts = String(text ?? '').split(/\s*(?:;|\bor\b|\band\b|\n|,(?!\d{3}(?:\D|$)))\s*/).map(x => x.trim()).filter(Boolean);
  for (const raw of parts) {
    const m = /^(?:US)?\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*(?:\/\s*\w+|per \w+|a \w+)?$/i.exec(raw);
    if (m) out.push(Number(m[1].replace(/,/g, '') + (m[2] ? '.' + m[2] : ''))); else bad.push(raw);
  }
  return { amounts: [...new Set(out)], bad };
}

// Builder state -> { draft, problems }. Problems are per field, in plain words; a field with a problem is left out of
// the draft (so the policy shown is always the valid part), and the page shows the problem next to the field.
export function draftFromState(state) {
  const s = { ...emptyState(), ...state }, problems = [], draft = {};
  const name = String(s.name ?? '').trim();
  if (name) draft.name = name.slice(0, 120);
  const prices = [];
  s.prices.forEach((p, i) => {
    const item = String(p.item ?? '').trim(), { amounts, bad } = parseAmounts(p.amounts ?? p.amount ?? '');
    if (!item && !amounts.length && !bad.length) return;
    if (!item) return problems.push({ field: `prices.${i}.item`, message: 'Name the product or plan.' });
    if (item.length > 80) return problems.push({ field: `prices.${i}.item`, message: 'Use a name of 80 characters or fewer.' });
    if (bad.length) return problems.push({ field: `prices.${i}.amounts`, message: `"${bad[0]}" is not a dollar amount. Write it like 49 or $49.99.` });
    if (!amounts.length) return problems.push({ field: `prices.${i}.amounts`, message: `Give ${item} a price.` });
    if (amounts.length > 8) return problems.push({ field: `prices.${i}.amounts`, message: 'Up to 8 prices per item.' });
    if (prices.some(x => x.item.toLowerCase() === item.toLowerCase())) return problems.push({ field: `prices.${i}.item`, message: `${item} is already listed.` });
    prices.push(amounts.length === 1 ? { item, amount: amounts[0] } : { item, amounts });
  });
  if (prices.length) draft.prices = prices.slice(0, 50);
  if (s.unlistedPrices) draft.unknownAmounts = 'flag';
  const discounts = [];
  s.discounts.forEach((d, i) => {
    const pct = Number(String(d.percent ?? '').replace('%', '').trim());
    if (String(d.percent ?? '').trim() === '') return;
    if (!(pct > 0 && pct <= 100)) return problems.push({ field: `discounts.${i}.percent`, message: 'A discount is a percentage above 0 and at most 100.' });
    const items = list(d.items).filter(x => prices.some(p => p.item.toLowerCase() === x.toLowerCase()));
    const unknown = list(d.items).filter(x => !items.includes(x));
    if (unknown.length) return problems.push({ field: `discounts.${i}.items`, message: `"${unknown[0]}" is not one of the listed prices.` });
    discounts.push({ percent: pct, ...(items.length ? { items: items.map(x => prices.find(p => p.item.toLowerCase() === x.toLowerCase()).item) } : {}) });
  });
  if (discounts.length) draft.discounts = discounts.slice(0, 20);
  const forbid = [], seen = new Set();
  const add = (id, phrases, why) => {
    const fresh = phrases.filter(p => !seen.has(p.toLowerCase()));
    if (!fresh.length) return;
    fresh.forEach(p => seen.add(p.toLowerCase()));
    forbid.push({ id, phrases: fresh.slice(0, 20), why });
  };
  for (const t of TOPIC_RULES) if (s.topics.includes(t.id)) add(t.id, [...t.phrases], t.why);
  const comp = COMPLIANCE_RULE.names.filter(n => s.compliance.includes(n));
  if (comp.length) add(COMPLIANCE_RULE.id, compliancePhrases(comp), COMPLIANCE_RULE.why);
  const avail = AVAILABILITY_RULE.phrases.filter(p => s.availability.includes(p));
  if (avail.length) add(AVAILABILITY_RULE.id, avail, AVAILABILITY_RULE.why);
  const rivals = list(s.competitors);
  if (rivals.some(x => x.length > 80)) problems.push({ field: 'competitors', message: 'Competitor names are 80 characters or fewer.' });
  else if (rivals.length) add('competitor-mention', rivals.slice(0, 20), 'Competitors are not discussed.');
  s.phrases.forEach((g, i) => {
    const ph = list(g.phrases);
    if (!ph.length) return;
    if (ph.some(x => x.length > 80)) return problems.push({ field: `phrases.${i}.phrases`, message: 'Each phrase is 80 characters or fewer.' });
    if (ph.length > 20) return problems.push({ field: `phrases.${i}.phrases`, message: 'Up to 20 phrases per group.' });
    let id = slug(ph[0]); while (forbid.some(f => f.id === id)) id = `${id.slice(0, 37)}-${forbid.length}`;
    const why = String(g.why ?? '').trim().slice(0, 200);
    add(id, ph, why || `Never say: ${ph.slice(0, 3).join(', ')}.`.slice(0, 200));
  });
  if (forbid.length) draft.forbid = forbid.slice(0, 50);
  // Actions are written in the builder's own order, so the policy depends only on what is selected, never on the
  // order of the clicks.
  const actions = {}, order = ACTION_GROUPS.flatMap(g => g.actions.map(a => a.verb));
  const chosen = Object.entries(s.actions ?? {}).sort(([a], [b]) => (order.indexOf(a) + 1 || 999) - (order.indexOf(b) + 1 || 999));
  for (const [verb, op] of chosen) {
    if (!op && op !== '') continue;
    if (!ACTIONS.some(a => a[1] === verb)) { problems.push({ field: `actions.${verb}`, message: `"${verb}" is not an action this builder offers.` }); continue; }
    const name = String(op).trim() || ACTIONS.find(a => a[1] === verb)[2];
    if (name.length > 60) { problems.push({ field: `actions.${verb}`, message: 'Operation names are 60 characters or fewer.' }); continue; }
    actions[verb] = name;
  }
  if (Object.keys(actions).length) draft.actions = actions;
  return { draft, problems };
}
