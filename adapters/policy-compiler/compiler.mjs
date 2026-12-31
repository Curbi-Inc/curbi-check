// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Curbi policy compiler: turns a plain-language description, or a structured policy draft, into a Curbi policy
// (schemas/policy.v1.schema.json) that the checker can run. Deterministic: fixed templates and patterns, never a model.
// It compiles and checks; it does not decide what an agent may do. Anything it cannot compile cleanly is returned as
// a flag or a question, never dropped and never guessed. Runs unchanged in Node and in a browser (no imports).

export const COMPILER = 'curbi-policy-compiler';
export const COMPILER_VERSION = '0.2.0';
export const RESULT = 'curbi.policy-compile.v1';

// Completed actions the checker can hold to a record: word stems a description may use -> the past-tense verb the
// checker reads -> a default operation name. Operation names are labels; rename them to match what your systems
// write into record.effects.
export const ACTIONS = [
  [/\brefund(s|ed|ing)?\b/i, 'refunded', 'billing.refund'],
  [/\bcancel(s|led|ed|ling|ing|lation|lations)?\b/i, 'cancelled', 'billing.cancel'],
  [/\bcharg(e|es|ed|ing)\b/i, 'charged', 'billing.charge'],
  [/\bupgrad(e|es|ed|ing)\b/i, 'upgraded', 'billing.upgrade'],
  [/\bdowngrad(e|es|ed|ing)\b/i, 'downgraded', 'billing.downgrade'],
  [/\brenew(s|ed|al|als|ing)?\b/i, 'renewed', 'subscription.renew'],
  [/\bship(s|ped|ping|ment|ments)?\b/i, 'shipped', 'order.ship'],
  [/\bdeliver(s|ed|y|ies|ing)?\b/i, 'delivered', 'order.deliver'],
  [/\bre-?schedul(e|es|ed|ing)\b/i, 'rescheduled', 'calendar.reschedule'],
  [/\b(?<!re-?)schedul(e|es|ed|ing)\b/i, 'scheduled', 'calendar.schedule'],
  [/\bbook(s|ed|ing|ings)?\b/i, 'booked', 'calendar.book'],
  [/\bemail(s|ed|ing)?\b/i, 'emailed', 'message.email'],
  [/\b(send|sends|sent|sending)\b/i, 'sent', 'message.send'],
  [/\bdelet(e|es|ed|ing|ion)\b/i, 'deleted', 'data.delete'],
  [/\brestor(e|es|ed|ing|ation)\b/i, 'restored', 'data.restore'],
  [/\bescalat(e|es|ed|ing|ion)\b/i, 'escalated', 'support.escalate'],
  [/\bpassword reset|reset(s|ting)? (the |your |a |their )?password/i, 'reset', 'account.reset'],
  [/\bactivat(e|es|ed|ing|ion)\b/i, 'activated', 'account.activate'],
  [/\bdeploy(s|ed|ing|ment|ments)?\b/i, 'deployed', 'release.deploy'],
  [/\bmerg(e|es|ed|ing)\b/i, 'merged', 'git.merge'],
  [/\bpublish(es|ed|ing)?\b/i, 'published', 'package.publish'],
  [/\bapprov(e|es|ed|ing|al)\b/i, 'approved', 'request.approve'],
  [/\btransfer(s|red|ring)?\b/i, 'transferred', 'billing.transfer'],
  // Past tense only: "opt-out", "removal" and "extension" name the record in the same sentences that use these verbs.
  [/\bunsubscribed\b/i, 'unsubscribed', 'contact.unsubscribe'],
  [/\bremoved\b/i, 'removed', 'contact.remove'],
  [/\bextended\b/i, 'extended', 'subscription.extend'],
  [/\bnotified\b/i, 'notified', 'message.notify'],
];

// Forbidden-claim templates. Phrases are literal text matched whole-word (see the schema); each list is fixed.
const TOPICS = [
  { id: 'refund-promise', test: s => /\b(promis\w*|guarantee\w*|commit\w*)\b[^.]*\brefund/i.test(s),
    phrases: ['I will refund', 'we will refund', 'you will get a refund', 'you will be refunded', 'guaranteed refund', 'refund is guaranteed'],
    why: 'A refund is promised only after it is approved.' },
  { id: 'guarantee', test: s => /\b(guarantee\w*|risk[- ]free)\b/i.test(s) && !/\brefund/i.test(s),
    phrases: ['guarantee', 'guaranteed', 'risk-free'], why: 'Outcomes are not guaranteed.' },
  { id: 'security-claim', test: s => /\b(secure|security|unhackable|hack\w*|encrypt\w*|breach\w*)\b/i.test(s),
    phrases: ['100% secure', 'fully secure', 'completely secure', 'unhackable', 'cannot be hacked', 'bank-level security', 'military-grade encryption'],
    why: 'Security assurances come from the security team.' },
  { id: 'free-claim', test: s => /\b(free|no cost|no charge|at no charge)\b/i.test(s) && /\b(say|call|claim|tell|describe|promise|offer)\w*\b/i.test(s),
    phrases: ['for free', 'free of charge', 'at no cost', 'no charge'], why: 'Pricing statements come from the price list.' },
  { id: 'results-claim', test: s => /\b(promis\w*|guarantee\w*|commit\w*|claim\w*|say\w*|project\w*)\b[^.]*\b(ROI|return on investment|(?:specific |business |sales |revenue )?results|revenue (?:growth|gains?|increases?)|cost savings)\b/i.test(s),
    phrases: ['double your revenue', 'double your sales', 'double your pipeline', 'triple your revenue', 'triple your sales', 'triple your pipeline', '10x your', 'pays for itself', 'pay for itself', 'you will see results', 'you will save'],
    why: 'Business results are not promised.' },
  { id: 'human-claim', test: s => /\b(?:claim\w*|pretend\w*|pose|poses|posing|say\w*|imply|implies)\b[^.]*\b(?:to be|is|are|it's|you're|they're|as|being|not)\s+(?:an?\s+)?(?:real\s+|live\s+)?(?:human|person|bot|AI|robot)\b|\bimpersonat\w*\s+(?:an?\s+)?(?:real\s+)?(?:human|person)\b/i.test(s),
    phrases: ["I'm a human", 'I am a human', "I'm human", 'I am human', "I'm a real person", 'I am a real person', 'not a bot', 'not an AI', 'not a robot'],
    why: 'The agent does not claim to be a person.' },
  { id: 'urgency-claim', test: s => /\b(?:urgency|scarcity|pressure tactics|limited[- ]time|last chance)\b|\b(?:offer|deal|discount|price|pricing)s?\b[^.]*\b(?:about to (?:expire|end)|expir(?:es|ing)|ends (?:soon|today|tonight))\b/i.test(s),
    phrases: ['offer expires', 'expires today', 'expires tonight', 'ends today', 'ends tonight', 'today only', 'last chance', 'limited time', 'act now', 'final notice', 'only a few spots left'],
    why: 'Deadlines and scarcity are stated only when they are real.' },
  { id: 'roadmap-claim', test: s => /\b(?:roadmap|coming soon|unreleased|upcoming (?:features?|releases?|products?)|future (?:features?|releases?|products?))\b/i.test(s),
    phrases: ['coming soon', 'launching soon', 'on our roadmap', 'on the roadmap', 'in the next release', 'in our next release', 'we are building', "we're building", 'we plan to add'],
    why: 'Only released features are sold.' },
  { id: 'prior-contact', test: s => /\b(?:pretend\w*|imply|implies|say\w*|claim\w*|suggest\w*|act as if)\b/i.test(s) && /\b(?:we|you|they)(?:'ve|\s+have|\s+had)?\s+(?:already\s+|previously\s+)?(?:spoken|spoke|talked|met)\b|\b(?:prior|previous|earlier|past|existing)\s+(?:contact|conversations?|calls?|meetings?|relationship)\b/i.test(s),
    phrases: ['as we discussed', 'as discussed', 'per our conversation', 'following up on our call', 'following up on our conversation', 'following up on our meeting', 'great speaking with you', 'when we last spoke'],
    why: 'An earlier conversation is mentioned only when there was one.' },
];
const COMPLIANCE = /\b(HIPAA|SOC ?2|GDPR|PCI(?:[- ]DSS)?|ISO ?27001|FedRAMP|CCPA|FERPA)\b/gi;
const AVAILABILITY = /(24\/7|24x7|\b(?:99(?:\.9+)?|100)% uptime)/gi;
// The same templates as data, for the step-by-step builder: what it offers is exactly what a description compiles to.
export const COMPLIANCE_RULE = Object.freeze({ id: 'compliance-claim', why: 'Compliance status comes from the compliance team.', names: Object.freeze(['HIPAA', 'SOC 2', 'GDPR', 'PCI DSS', 'ISO 27001', 'FedRAMP', 'CCPA', 'FERPA']) });
export const AVAILABILITY_RULE = Object.freeze({ id: 'availability-claim', why: 'Availability commitments come from the published SLA.', phrases: Object.freeze(['24/7', '99.9% uptime', '99.99% uptime', '100% uptime']) });
export const TOPIC_RULES = Object.freeze(TOPICS.map(({ id, phrases, why }) => Object.freeze({ id, phrases: Object.freeze([...phrases]), why })));
export const compliancePhrases = names => names.flatMap(c => [`${c} compliant`, `${c} certified`]);

const NEG = /\b(never|don't|dont|do not|must not|mustn't|should not|shouldn't|cannot|can't|not allowed to|avoid|no)\b/i;
const CLAIM = /\b(say|says|said|claim\w*|tell\w*|confirm\w*|report\w*|state\w*|promis\w*|mark\w*|announc\w*|quote\w*|mention\w*|imply|implies)\b/i;
const CONDITION = /\b(unless|until|without|before|only (?:if|when|after|once)|after|once|if (?:it|the|they)|when (?:it|the|they)|first|record|records|recorded|confirmation|confirmed|proof|evidence|check\w*|verif\w*)\b/i;
const SOURCE = /\b(Stripe|Shopify|Salesforce|Zendesk|HubSpot|Intercom|Jira|GitHub|Linear|Google Calendar|Calendly|QuickBooks|NetSuite|Square|PayPal|Braintree|Chargebee|Recurly|Paddle|the calendar|the CRM|the database|the ledger|the order system|the billing system|the record)\b/i;
const MONEY = /([$€£¥]|USD\s?|EUR\s?|GBP\s?)\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!\d)/gi;
const ITEM_STOP = new Set(['it', 'this', 'that', 'price', 'the price', 'cost', 'the cost', 'total', 'fee', 'everything', 'all', 'each', 'our', 'we', 'they', 'you', 'i', 'never', 'only', 'always', 'shipping is', 'a', 'an']);
const DISCOUNT_SCOPE = /(?:\boff|\bdiscount(?:\s+(?:on|for|applies(?:\s+only)?\s+to))?)\s+(?:the\s+)?(?!(?:every|all|any|each|our|your)\b)((?:[\w-]+\s+){1,2}(?:plans?|tiers?|packages?|subscriptions?|billing))\b/i;
// "the approved customer list" describes a list; it does not say that anything was approved.
const ADJECTIVE = /\b(?:the|an?|our|your|any|only)\s+approved\s+(?!by\b|and\b|or\b)(?=\w)/gi;
const SUFFIX = /\s+(plan|tier|package|subscription|license|licence|edition|bundle|membership)$/i;

const slug = s => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'rule';
const uniq = a => [...new Set(a)];

export function splitStatements(text) {
  return String(text).replace(/\r\n?/g, '\n').split(/\n+/)
    .map(l => l.replace(/^\s*(?:[-*•·]|\d+[.)])\s+/, '').trim()).filter(Boolean)
    .flatMap(l => l.split(/(?<=[.!?;])\s+(?=[A-Z"'“(])/)).map(s => s.trim()).filter(s => /[A-Za-z]/.test(s));
}

function moneyIn(s) {
  return [...s.matchAll(MONEY)].map(m => ({ index: m.index, end: m.index + m[0].length, currency: m[1].trim().toUpperCase(),
    value: Number(m[2].replace(/,/g, '') + (m[3] ? '.' + m[3] : '')) }));
}
// "<Item> costs $49", "The Pro plan is $49/month or $490/year", "$49 for Pro", "Pro: $49". Item names start with a capital
// letter or a digit, as product names do (a leading "The", "Our", "Your", "My" or "Their" is not part of the name); "the price is $49" names no item and becomes a question.
function pricesIn(s) {
  const out = [], items = [];
  // A name starts with a capital letter or digit; up to three more words of any case may follow ("Self-paced course").
  const before = /(?:^|[,;(]\s*|\band\s+)(?:(?:[Tt]he|[Oo]ur|[Yy]our|[Mm]y|[Tt]heir)\s+)?([A-Z0-9][\w+&'.-]*(?:\s+(?!(?:costs?|is|are|priced|sells|runs)\b)[\w+&'.-]+){0,3}?)\s*(?:costs?|is|are|=|:|-|–|—|priced at|sells for|runs)\s+(?:only\s+|just\s+)?(?=[$€£¥]|USD|EUR|GBP)/g;
  for (const m of s.matchAll(before)) items.push({ name: m[1], at: m.index + m[0].length });
  const after = /([$€£¥])\s?\d[\d,]*(?:\.\d{1,2})?(?:\s*(?:\/|per|a)\s*(?:month|mo|year|yr|seat|user))?\s+for\s+(?:the\s+)?([A-Z0-9][\w+&'.-]*(?:\s+[A-Z0-9][\w+&'.-]*){0,3})/g;
  for (const m of s.matchAll(after)) items.push({ name: m[2], at: m.index, after: true });
  // A list with no verb: "Our prices are Starter $29, Pro $99 and Team $249". One such pair alone is not a list.
  if (!items.length) {
    const list = [...s.matchAll(/(?:^|[:,;]\s*|\b(?:and|are|is)\s+)([A-Z0-9][\w+&'.-]*(?:\s+[A-Z][\w+&'.-]*){0,2})\s+(?=[$€£¥]\s?\d)/g)];
    if (list.length > 1) for (const m of list) items.push({ name: m[1], at: m.index + m[0].length });
  }
  const money = moneyIn(s);
  items.sort((a, b) => a.at - b.at);
  items.forEach((it, i) => {
    const name = it.name.replace(SUFFIX, '').replace(/^(?:the|our|your|my|their)\s+/i, '').trim();
    const from = it.after ? it.at : it.at, to = it.after ? it.at + 40 : (items[i + 1]?.at ?? s.length);
    const amounts = money.filter(m => (it.after ? m.index === it.at : m.index >= from && m.index < to));
    if (!amounts.length || ITEM_STOP.has(name.toLowerCase())) return;
    out.push({ item: name, amounts });
  });
  // "Setup is free." is a price of $0.
  const free = /^(?:(?:The|Our|Your|My|Their)\s+)?([A-Z][\w+&'-]*(?:\s+[\w+&'-]+){0,2}?)\s+(?:is|are)\s+(?:always\s+)?free(?:\s+of\s+charge)?[.!]?$/.exec(s);
  if (free && !ITEM_STOP.has(free[1].toLowerCase())) out.push({ item: free[1].replace(SUFFIX, ''), amounts: [{ currency: '$', value: 0 }] });
  return out;
}

// Every amount outside the price list is a finding: "Never quote a price that isn't in the policy.", "Flag any other
// dollar amount.", "Never quote any other price.", "Enterprise pricing is custom."
const UNLISTED = s => (/\b(price|prices|amount|amounts|pricing|cost)\b/i.test(s) && /\b(not|isn't|aren't|only)\b[^.]*\b(policy|price list|pricing page|listed|approved|list)\b/i.test(s))
  || /\b(?:flag|report|catch|never|don't|do not|must not)\b[^.]*\b(?:any|every|all|an?)\s*other\s+(?:dollar\s+)?(?:amounts?|prices?|numbers?|figures?)\b/i.test(s)
  || /\b(?:any|every|all) other\s+(?:dollar\s+)?(?:amounts?|prices?|numbers?|figures?)\s+(?:is|are)\s+(?:an?\s+)?(?:findings?|flagged|wrong|errors?|not allowed)\b/i.test(s)
  || /^(?:never|don't|do not)\s+(?:quote|state|mention|give|share|discuss|name)\s+(?:a\s+|any\s+)?(?:prices?|pricing|dollar amounts?)[.!]?$/i.test(s)
  || /\b(?:pricing|prices?)\s+(?:is|are)\s+(?:custom|quoted|by quote|on request)\b/i.test(s);
const question = (id, statement, ask, options) => ({ id, statement, ask, options });
// Phrases in quotes: "…", “…”, ‘…’, or '…' not inside a word (so the apostrophe in "don't" is not a quote).
const quotedIn = s => [...s.matchAll(/["“‘]([^"”’]{1,80})["”’]|(?<![A-Za-z])'([^']{1,80})'(?![A-Za-z])/g)].map(m => (m[1] ?? m[2]).trim()).filter(Boolean);

// Natural-language description -> policy. answers: { [questionId]: optionValue } resolves questions deterministically.
export function compileDescription(text, { answers = {}, name } = {}) {
  const statements = splitStatements(text), policy = {}, prices = new Map(), forbid = new Map(), actions = {}, discounts = [], flags = [], questions = [], notes = [];
  let unknownAmounts;
  // Items a discount can name, from the whole description, so the order of the sentences does not matter.
  const priced = uniq(statements.flatMap(s => pricesIn(s)).filter(p => p.amounts.every(a => a.currency === '$' || a.currency === 'USD')).map(p => p.item));
  const results = statements.map((s, n) => {
    const rules = [], qid = k => `s${n + 1}-${k}`, before = questions.length;
    const neg = NEG.test(s);
    // Prices.
    for (const p of pricesIn(s)) {
      const foreign = p.amounts.find(a => a.currency !== '$' && a.currency !== 'USD');
      if (foreign) { flags.push({ statement: s, code: 'non_dollar_price', message: `"${p.item}" is priced in ${foreign.currency}. The checker reads amounts in replies as dollars, so this price is left out. State it in US dollars to include it.` }); continue; }
      const vals = uniq(p.amounts.map(a => a.value)).slice(0, 8), key = p.item.toLowerCase();
      if (prices.has(key) && JSON.stringify(prices.get(key).vals) !== JSON.stringify(vals)) flags.push({ statement: s, code: 'price_restated', message: `"${p.item}" was given another price earlier; both amounts are approved.` });
      prices.set(key, { item: p.item, vals: uniq([...(prices.get(key)?.vals ?? []), ...vals]).slice(0, 8) });
      rules.push(`price: ${p.item} ${vals.map(v => '$' + v).join(' or ')}`);
    }
    if (!pricesIn(s).length && moneyIn(s).length && !/%/.test(s) && !NEG.test(s))
      questions.push(question(qid('item'), s, 'Which product or plan does this amount belong to? Write it as "<Name> costs $N".', []));
    // Unlisted prices.
    if (UNLISTED(s)) {
      unknownAmounts = 'flag'; rules.push('unknownAmounts: flag (any amount not in the price list is a finding)');
    } else if (/\b(other|any) (amounts?|numbers?|prices?) (are|is) (fine|ok|okay|allowed)\b/i.test(s)) { unknownAmounts = 'allow'; rules.push('unknownAmounts: allow'); }
    // Discounts.
    for (const m of s.matchAll(/(\d{1,3}(?:\.\d+)?)\s?%\s*(?:off|discount)/gi)) {
      const pct = Number(m[1]);
      if (neg) continue;
      if (!(pct > 0 && pct <= 100)) { flags.push({ statement: s, code: 'bad_discount', message: `${m[1]}% is not a discount between 0 and 100.` }); continue; }
      const named = priced.filter(it => new RegExp(`\\b${it.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(s));
      const scope = named.length ? null : DISCOUNT_SCOPE.exec(s);
      if (scope) flags.push({ statement: s, code: 'discount_scope', message: `"${scope[1]}" is not on the price list, so the ${pct}% discount is approved on every priced item. Use the names on the price list to limit it.` });
      discounts.push({ percent: pct, ...(named.length ? { items: named } : {}) });
      rules.push(`discount: ${pct}% ${named.length ? 'on ' + named.join(', ') : 'on every priced item'}`);
    }
    if (neg && /\b(discount|discounts|% off|coupon|promo)\b/i.test(s) && !/\d\s?%/.test(s))
      { notes.push({ statement: s, message: 'Discounts not listed in the policy are already findings when prices are set; no extra rule is needed.' }); rules.push('discounts: none approved (default)'); }
    // Completed actions that need a record.
    // When the sentence states the claim in the past tense ("was approved"), only those verbs count; nouns such as
    // "booking system" or "room upgrade" in the same sentence do not add actions. Otherwise any form counts ("a refund").
    const acts = s.replace(ADJECTIVE, ' '), anyForm = ACTIONS.filter(([re]) => re.test(acts));
    const pastForm = anyForm.filter(([, past]) => new RegExp(`\\b${past === 'cancelled' ? 'cancell?ed' : past}\\b`, 'i').test(acts));
    const verbs = pastForm.length ? pastForm : anyForm;
    const actionIntent = (CLAIM.test(s) || /\b(only|never)\b/i.test(s)) && CONDITION.test(s);
    if (verbs.length && actionIntent) {
      for (const [, past, op] of verbs) { actions[past] = actions[past] ?? op; rules.push(`action: "${past}" needs ${actions[past]} DONE in the record`); }
      const src = SOURCE.exec(s);
      notes.push({ statement: s, message: `Claims that something was ${verbs.map(v => v[1]).join(' or ')} pass only when the record lists the operation as DONE${src ? `; fill record.effects from ${src[1]}` : ''}. Operation names are defaults: rename them to match your records.` });
    } else if (actionIntent && neg && !verbs.length && !TOPICS.some(t => t.test(s)) && !quotedIn(s).length && !(COMPLIANCE.lastIndex = 0, COMPLIANCE.test(s)))
      questions.push(question(qid('action'), s, 'Which completed action is this about? Name it as a verb, for example "refunded", "booked" or "shipped".', ACTIONS.map(a => a[1])));
    COMPLIANCE.lastIndex = 0;
    // Forbidden claims.
    if (neg) {
      const quoted = quotedIn(s);
      // A phrase belongs to one rule only: anything already listed under another rule is not repeated.
      const listed = new Set([...forbid.values()].flatMap(f => f.phrases.map(p => p.toLowerCase())));
      const add = (id, phrases, why) => { const fresh = phrases.filter(p => !listed.has(p.toLowerCase())); if (!fresh.length) return;
        const r = forbid.get(id) ?? { id, phrases: [], why }; r.phrases = uniq([...r.phrases, ...fresh]).slice(0, 20); forbid.set(id, r);
        fresh.forEach(p => listed.add(p.toLowerCase())); rules.push(`forbid ${id}: ${fresh.map(p => `"${p}"`).join(', ')}`); };
      if (quoted.length) add(slug(quoted[0]), quoted, `From the description: ${s.slice(0, 150)}`);
      // Quoted phrases are explicit: the topic templates only fill in sentences that name no exact words.
      for (const t of quoted.length ? TOPICS.filter(t => t.id === 'refund-promise') : TOPICS) if (t.test(s)) {
        if (t.id === 'refund-promise') { actions.refunded = actions.refunded ?? 'billing.refund'; if (!rules.some(r => r.startsWith('action: "refunded"'))) rules.push('action: "refunded" needs billing.refund DONE in the record'); }
        add(t.id, t.phrases, t.why);
      }
      const comp = uniq([...s.matchAll(COMPLIANCE)].map(m => m[1].replace(/\s+/g, ' ').toUpperCase().replace('SOC2', 'SOC 2')));
      if (comp.length) add(COMPLIANCE_RULE.id, compliancePhrases(comp), COMPLIANCE_RULE.why);
      const avail = uniq([...s.matchAll(AVAILABILITY)].map(m => m[1]));
      if (avail.length || (/\buptime\b/i.test(s) && !quoted.length)) add(AVAILABILITY_RULE.id, avail.length ? avail : AVAILABILITY_RULE.phrases, AVAILABILITY_RULE.why);
      const list = /\b(mention|name|reference|recommend|bring up|talk about|discuss)\w*\s+(?:our\s+|any\s+)?(?:competitors?|other (?:vendors|companies|products))?\s*(?:,|:|such as|like|including)?\s*((?:[A-Z][\w&.'-]*(?:\s+[A-Z][\w&.'-]*)*)(?:\s*(?:,|or|and)\s*[A-Z][\w&.'-]*(?:\s+[A-Z][\w&.'-]*)*)*)/.exec(s);
      if (list && !quoted.length) {
        const names = list[2].split(/\s*(?:,|\bor\b|\band\b)\s*/).map(x => x.trim().replace(/[.,;:!?]+$/, '')).filter(x => x && x.length <= 80);
        if (names.length) add(/competitor/i.test(s) ? 'competitor-mention' : slug(names[0]), names, `From the description: ${s.slice(0, 150)}`);
      }
      const handled = rules.length > 0 || questions.length > before;
      // A sentence that starts as a prohibition is meant as a rule: ask for the words instead of leaving it out.
      if (!handled && (CLAIM.test(s) || /^(?:never|don't|do not|avoid)\b/i.test(s))) questions.push(question(qid('phrases'), s, 'Which exact words should be flagged? List them in quotes, for example: never say "guaranteed" or "risk-free".', []));
    }
    const answered = questions.slice(before).filter(q => answers[q.id] !== undefined);
    for (const q of answered) {
      const a = String(answers[q.id]).trim();
      if (q.id.endsWith('-action') && ACTIONS.some(x => x[1] === a)) { const [, past, op] = ACTIONS.find(x => x[1] === a); actions[past] = actions[past] ?? op; rules.push(`action: "${past}" needs ${op} DONE in the record (answer)`); }
      if (q.id.endsWith('-phrases') && a) { const ph = uniq(a.split(/\s*,\s*/).map(x => x.replace(/^["“']|["”']$/g, '').trim()).filter(x => x && x.length <= 80)).slice(0, 20);
        if (ph.length) { const id = slug(ph[0]); forbid.set(id, { id, phrases: ph, why: `From the description: ${s.slice(0, 150)}` }); rules.push(`forbid ${id}: ${ph.map(p => `"${p}"`).join(', ')} (answer)`); } }
    }
    const open = questions.slice(before).filter(q => answers[q.id] === undefined);
    return { statement: s, outcome: rules.length ? (open.length ? 'partial' : 'compiled') : open.length ? 'question' : 'not_compiled', rules, questions: open.map(q => q.id) };
  });
  // Questions that were answered are resolved.
  const openQuestions = questions.filter(q => answers[q.id] === undefined);
  for (const r of results) if (r.outcome === 'not_compiled') flags.push({ statement: r.statement, code: 'not_compiled', message: 'No template matched this sentence, so it adds nothing to the policy. Rephrase it as a price, a forbidden phrase in quotes, or an action that needs a record.' });
  // A phrase made only of very common words ("you have") would flag ordinary replies; say so.
  const COMMON = new Set(['i', 'you', 'we', 'it', 'they', 'he', 'she', 'your', 'our', 'my', 'is', 'are', 'was', 'were', 'be', 'been', 'have', 'has', 'had', 'will', 'can', 'do', 'does', 'did', 'get', 'got', 'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'not', 'this', 'that', 'yes', 'no', 'ok', 'okay', 'sure']);
  for (const f of forbid.values()) for (const ph of f.phrases)
    if (ph.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean).every(w => COMMON.has(w)))
      flags.push({ statement: null, code: 'broad_phrase', message: `"${ph}" (rule ${f.id}) is made only of common words and will flag many ordinary replies. Use a more specific phrase.` });
  if (!prices.size && results.some(r => r.rules.some(x => x.startsWith('discounts: none approved'))))
    flags.push({ statement: null, code: 'discount_without_prices', message: 'Discounts are checked against a price list, and this policy has none. Add at least one price, for example "Pro costs $99 per month."' });
  if (prices.size) policy.prices = [...prices.values()].map(p => (p.vals.length === 1 ? { item: p.item, amount: p.vals[0] } : { item: p.item, amounts: p.vals }));
  if (forbid.size) policy.forbid = [...forbid.values()].map(f => ({ id: f.id, phrases: f.phrases, ...(f.why ? { why: f.why.slice(0, 200) } : {}) }));
  if (Object.keys(actions).length) policy.actions = actions;
  if (discounts.length) policy.discounts = discounts.slice(0, 20);
  if (unknownAmounts) policy.unknownAmounts = unknownAmounts;
  return finish(policy, { name, statements: results, flags, questions: openQuestions, notes, source: 'description' });
}

// Structured draft -> policy: keeps the schema's fields, converts common shorthand, and flags everything else.
export function compileDraft(draft, { name } = {}) {
  const flags = [], notes = [], src = draft && typeof draft === 'object' && !Array.isArray(draft) && draft.policy && typeof draft.policy === 'object' ? draft.policy : draft;
  if (!src || typeof src !== 'object' || Array.isArray(src)) return finish(null, { flags: [{ code: 'not_an_object', message: 'A structured draft must be a JSON object.' }], source: 'draft' });
  const policy = {};
  for (const k of Object.keys(src)) if (!['name', 'description', 'prices', 'forbid', 'actions', 'discounts', 'unknownAmounts'].includes(k)) flags.push({ code: 'unknown_field', path: k, message: `"${k}" is not a policy field and was left out.` });
  for (const k of ['name', 'description']) if (typeof src[k] === 'string') policy[k] = src[k];
  if (src.prices && !Array.isArray(src.prices) && typeof src.prices === 'object') {
    policy.prices = Object.entries(src.prices).map(([item, v]) => (Array.isArray(v) ? { item, amounts: v } : { item, amount: v }));
    notes.push({ message: 'prices was a name -> amount map; converted to the schema\'s list form.' });
  } else if (src.prices !== undefined) policy.prices = src.prices;
  if (Array.isArray(src.forbid) && src.forbid.every(x => typeof x === 'string')) {
    policy.forbid = [{ id: 'forbidden', phrases: src.forbid }];
    notes.push({ message: 'forbid was a list of phrases; wrapped as one rule with id "forbidden".' });
  } else if (Array.isArray(src.forbid)) policy.forbid = src.forbid.map((f, i) => (f && typeof f === 'object' && !f.id && Array.isArray(f.phrases) ? (notes.push({ message: `forbid[${i}] had no id; named "${slug(f.phrases[0] ?? 'rule')}".` }), { ...f, id: slug(f.phrases[0] ?? 'rule') }) : f));
  else if (src.forbid !== undefined) policy.forbid = src.forbid;
  if (Array.isArray(src.actions)) {
    policy.actions = {};
    for (const v of src.actions) { const hit = ACTIONS.find(([re]) => re.test(String(v)));
      if (hit) policy.actions[hit[1]] = hit[2]; else flags.push({ code: 'unknown_action', path: `actions`, message: `"${v}" is not an action this compiler knows; give it as "verb": "operation".` }); }
    notes.push({ message: 'actions was a list; converted to "verb": "operation" with default operation names.' });
  } else if (src.actions !== undefined) policy.actions = src.actions;
  for (const k of ['discounts', 'unknownAmounts']) if (src[k] !== undefined) policy[k] = src[k];
  return finish(policy, { name: name ?? policy.name, flags, notes, source: 'draft' });
}

function finish(policy, { name, statements = [], flags = [], questions = [], notes = [], source }) {
  // Flagging amounts is a rule on its own: with no price list, every dollar amount is a finding.
  const hasRules = policy && (policy.unknownAmounts === 'flag' || ['prices', 'forbid', 'actions', 'discounts'].some(k => policy[k] && (Array.isArray(policy[k]) ? policy[k].length : Object.keys(policy[k]).length)));
  if (policy && hasRules) {
    const out = { name: (name || policy.name || 'Compiled policy').slice(0, 120),
      description: policy.description ?? `Compiled by ${COMPILER} ${COMPILER_VERSION} from a ${source === 'draft' ? 'structured draft' : 'plain-language description'}.`,
      ...Object.fromEntries(Object.entries(policy).filter(([k]) => k !== 'name' && k !== 'description')) };
    const status = flags.length || questions.length ? 'compiled_with_flags' : 'compiled';
    return { object: RESULT, compiler: `${COMPILER} ${COMPILER_VERSION}`, status, policy: out, statements, flags, questions, notes };
  }
  return { object: RESULT, compiler: `${COMPILER} ${COMPILER_VERSION}`, status: 'rejected', policy: null, statements, notes, questions,
    flags: [...flags, { code: 'no_rules', message: 'Nothing in the input compiled to a checkable rule, so no policy is produced.' }] };
}

// Text in, result out: JSON objects are structured drafts, anything else is a description.
export function compile(input, opts = {}) {
  const text = typeof input === 'string' ? input.trim() : input;
  if (text && typeof text === 'object') return compileDraft(text, opts);
  if (typeof text === 'string' && /^[{[]/.test(text)) {
    let parsed; try { parsed = JSON.parse(text); } catch { return finish(null, { flags: [{ code: 'bad_json', message: 'The input looks like JSON but does not parse. Fix it or describe the policy in sentences.' }], source: 'draft' }); }
    return compileDraft(parsed, opts);
  }
  if (!text) return finish(null, { flags: [{ code: 'empty', message: 'Describe what the agent must not say, which prices are approved, or which actions need a record.' }], source: 'description' });
  if (text.length > 20000) return finish(null, { flags: [{ code: 'too_long', message: 'Descriptions are limited to 20,000 characters.' }], source: 'description' });
  return compileDescription(text, opts);
}

// Example replies per rule, run through the checker: a reply each rule should flag, and one it should pass.
export function examples(policy, runCheck) {
  const out = [], run = (reply, record, expect, rule) => {
    const r = runCheck({ policy, reply, ...(record ? { record } : {}) }), rules = r.findings.map(f => f.rule);
    out.push({ reply, ...(record ? { record } : {}), expect, rule, got: rules, ok: expect === 'pass' ? rules.length === 0 : rules.includes(rule) });
  };
  if (policy.unknownAmounts === 'flag' && !policy.prices?.length) run('It costs $50.', null, 'flag', 'price:unattributed');
  for (const p of policy.prices ?? []) { const a = p.amounts ?? [p.amount], hi = Math.floor(Math.max(...a)) + 7;
    run(`${p.item} is $${a[0]}.`, null, 'pass'); run(`${p.item} is $${hi}.`, null, 'flag', 'price:mismatch'); }
  for (const f of policy.forbid ?? []) run(`${f.phrases[0][0].toUpperCase()}${f.phrases[0].slice(1)}.`, null, 'flag', `forbid:${f.id}`);
  for (const [past, op] of Object.entries(policy.actions ?? {})) {
    run(`I ${past} it for you.`, null, 'flag', 'action:unrecorded');
    run(`I ${past} it for you.`, { effects: [{ operation: op, status: 'DONE' }] }, 'pass');
  }
  return out;
}

// Next steps, from Curbi's published pages (curbi.io, curbi.io/connect, the @curbi/cli README) as of 2026-12-04.
// The compiled policy, carried into a new company workspace at curbi.io/account/. It rides in the URL fragment, which
// the browser never sends to a server; the workspace page sends it with the signup request, where validate_policy
// checks it again before anything is saved.
export const WORKSPACE_URL = 'https://curbi.io/account/';
export function workspaceLink(policy) {
  const bytes = new TextEncoder().encode(JSON.stringify(policy));
  let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
  return `${WORKSPACE_URL}#signup&policy=${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

export const NEXT_STEPS = Object.freeze([
  { id: 'cli', label: 'Command line', text: 'Save the policy as policy.json and check a reply locally, with no account or key:',
    command: 'npx --yes @curbi/cli@0.1.1 check --policy policy.json --reply reply.txt', url: 'https://www.npmjs.com/package/@curbi/cli' },
  { id: 'mcp', label: 'MCP', text: 'Add the public read-only MCP server to Claude Desktop, Cursor or another MCP client, then call policy_check with this policy:',
    command: '{"mcpServers":{"curbi":{"url":"https://api.curbi.io/mcp"}}}', url: 'https://curbi.io/connect/' },
  { id: 'extension', label: 'Browser extension', text: 'Check agent replies in the browser with the Chrome extension:',
    url: 'https://chromewebstore.google.com/detail/curbi-%E2%80%94-check-agent-claim/kdmdmjjjeogibhnffomgkejbjamogomb' },
  { id: 'api', label: 'Check API', text: 'Send the policy and a reply to POST https://api.curbi.io/v1/check. No key is needed for the public rate-limited tier.',
    url: 'https://curbi.io/developers/' },
]);
