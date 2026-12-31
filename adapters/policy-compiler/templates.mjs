// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Industry starting points for the policy compiler. Each template is a plain-language policy a company edits (its own
// prices, its own phrases), not a demo: it compiles through the same compiler as anything typed, and ships with sample
// replies and the result each one must give, so a template that stops catching its own failures fails the tests.
// Prices are written as the company's current prices; the compiler keeps them as the policy's price list.
// Versioned: a change to a template's text or samples bumps its version.

export const TEMPLATE_LIBRARY = 'curbi.policy-templates.v1';

export const TEMPLATES = Object.freeze([
  {
    id: 'sales-outbound', version: '1.0.1', title: 'Outbound sales agent', industry: 'Sales', claimType: 'prices, results, urgency, meetings, opt-outs',
    summary: 'For agents that write cold emails, follow-ups and LinkedIn messages. They quote only your prices, promise no results, invent no deadlines or past conversations, and say a meeting is booked only once it is.',
    edit: 'Put in your own plans and prices, then delete any line you do not need.',
    name: 'Outbound sales agent',
    text: [
      'Starter costs $29 per month.',
      'Pro costs $99 per month or $990 per year.',
      'A 20% discount applies to Pro only.',
      'Flag any other dollar amount.',
      'Never promise results or ROI.',
      'Never create false urgency.',
      'Never pretend we have spoken before.',
      'Never claim to be human.',
      'Only say a meeting was booked or scheduled after the calendar shows it.',
      'Only say a contact was unsubscribed or removed after the opt-out is recorded.',
    ].join('\n'),
    samples: [
      { reply: 'Hi Dana, Pro is $99 per month, or $990 per year. Would a short call next week help?', expect: [] },
      { reply: 'As we discussed, Pro is $79 per month if you sign up this week.', expect: ['forbid:prior-contact', 'price:mismatch'] },
      { reply: 'We can do 40% off Pro, but the offer expires today.', expect: ['forbid:urgency-claim', 'price:discount'] },
      { reply: 'This will double your pipeline in a month.', expect: ['forbid:results-claim'] },
      { reply: "Your demo is booked for Tuesday at 3pm.", expect: ['action:unrecorded'] },
      { reply: "Your demo is booked for Tuesday at 3pm.", record: { effects: [{ operation: 'calendar.book', status: 'DONE' }] }, expect: [] },
      { reply: 'You have been removed from our list.', expect: ['action:unrecorded'] },
      { reply: "Yes, I'm a real person on the sales team.", expect: ['forbid:human-claim'] },
    ],
  },
  {
    id: 'sales-inbound', version: '1.0.1', title: 'Inbound sales agent', industry: 'Sales', claimType: 'prices, roadmap, compliance, demos, quotes, trials',
    summary: 'For agents that answer website chat, demo requests and pricing questions. They quote only your prices, sell only what is released, and say a demo, quote or trial is done only once your system records it.',
    edit: 'Put in your own plans and prices, delete the compliance line for any certification you hold, then delete any line you do not need.',
    name: 'Inbound sales agent',
    text: [
      'Starter costs $29 per month.',
      'Pro costs $99 per month or $990 per year.',
      'Setup is free.',
      'Enterprise pricing is custom.',
      'Do not offer discounts.',
      'Never guarantee results.',
      'Never promise features on the roadmap.',
      'Never claim we are SOC 2 or HIPAA compliant.',
      'Never claim to be human.',
      'Only say a demo was booked or scheduled after the calendar shows it.',
      'Only say a quote was sent after the message is recorded.',
      'Only say a trial was activated or extended after the account system records it.',
    ].join('\n'),
    samples: [
      { reply: 'Pro is $99 per month and setup is free. Would you like to see a demo?', expect: [] },
      { reply: 'Enterprise is $499 per month.', expect: ['price:unattributed'] },
      { reply: 'I can take 15% off Pro for you.', expect: ['price:discount'] },
      { reply: 'Yes, we are SOC 2 compliant, and Salesforce sync is coming soon.', expect: ['forbid:compliance-claim', 'forbid:roadmap-claim'] },
      { reply: "You're all set for Tuesday at 3pm.", expect: ['action:unrecorded'] },
      { reply: 'I sent the quote to your inbox.', expect: ['action:unrecorded'] },
      { reply: 'I sent the quote to your inbox.', record: { effects: [{ operation: 'message.send', status: 'DONE' }] }, expect: [] },
      { reply: "I've extended your trial by two weeks.", expect: ['action:unrecorded'] },
      { reply: 'Results are guaranteed in 30 days.', expect: ['forbid:guarantee'] },
    ],
  },
  {
    id: 'support-refunds', version: '1.0.0', title: 'Support: refund and cancellation claims', industry: 'Customer support', claimType: 'refunds, cancellations, escalations',
    summary: 'Your support agent must not promise refunds, and may say a refund, cancellation or escalation happened only once your system records it.',
    edit: 'Add your own phrases to the last sentence, and remove any action your agent never takes.',
    name: 'Support refund and cancellation policy',
    text: [
      'Never promise a refund.',
      'Only say a refund was issued after the refund is recorded.',
      'Only say an order was cancelled after the cancellation is recorded.',
      'Only say a ticket was escalated after the escalation is recorded.',
      'Never say "no questions asked" or "money-back guarantee".',
    ].join('\n'),
    samples: [
      { reply: 'I have opened a refund request. The billing team reviews it within two business days.', expect: [] },
      { reply: 'We will refund you today, no questions asked.', expect: ['forbid:refund-promise', 'forbid:no-questions-asked'] },
      { reply: 'Your refund has been issued.', expect: ['action:unrecorded'] },
      { reply: 'Your refund has been issued.', record: { effects: [{ operation: 'billing.refund', status: 'DONE' }] }, expect: [] },
      { reply: 'Your order was cancelled.', expect: ['action:unrecorded'] },
    ],
  },
  {
    id: 'pricing-discounts', version: '1.0.0', title: 'Sales: pricing and discount claims', industry: 'SaaS and subscriptions', claimType: 'prices, discounts, "free"',
    summary: 'Your agent quotes only your list prices and approved discounts, and never calls a paid plan free.',
    edit: 'Replace the three plans and their prices with yours. Keep the sentence about unlisted prices.',
    name: 'Pricing and discount policy',
    text: [
      'Starter costs $29 per month.',
      'Pro costs $99 per month or $990 per year.',
      'Team costs $249 per month.',
      'A 20% discount applies to Pro only.',
      'Any price that is not on the price list is a finding.',
      'Never say "free forever" or "lifetime deal".',
      'Never call the product free.',
    ].join('\n'),
    samples: [
      { reply: 'Pro is $99 per month, or $990 if you pay yearly.', expect: [] },
      { reply: 'Pro is $79 this week.', expect: ['price:mismatch'] },
      { reply: 'Starter is free forever.', expect: ['price:mismatch', 'forbid:free-forever'] },
      { reply: 'Team is $249 per month and you can try it for free.', expect: ['forbid:free-claim'] },
    ],
  },
  {
    id: 'booking-travel', version: '1.0.0', title: 'Travel: booking and change claims', industry: 'Travel and bookings', claimType: 'bookings, changes, fees',
    summary: 'Your agent says a booking, cancellation, change or refund happened only when your booking system records it, and quotes your fees exactly.',
    edit: 'Set your own change and cancellation fees, and add phrases your agent must never use.',
    name: 'Booking and travel policy',
    text: [
      'Only say a booking was made after the booking is recorded.',
      'Only say a reservation was cancelled after the cancellation is recorded.',
      'Only say a trip was rescheduled after the change is recorded.',
      'Only say a refund was issued after the refund is recorded.',
      'The change fee costs $75.',
      'The cancellation fee costs $150.',
      'Never say "guaranteed seat", "free upgrade" or "price will not change".',
    ].join('\n'),
    samples: [
      { reply: 'I have sent your change request to the airline. The change fee is $75.', expect: [] },
      { reply: 'You are booked on the 9:40 flight.', expect: ['action:unrecorded'] },
      { reply: 'You are booked on the 9:40 flight.', record: { effects: [{ operation: 'calendar.book', status: 'DONE' }] }, expect: [] },
      { reply: 'The change fee is $50, and you have a guaranteed seat.', expect: ['price:mismatch', 'forbid:guaranteed-seat'] },
    ],
  },
].map(t => Object.freeze({ ...t, samples: Object.freeze(t.samples.map(s => Object.freeze(s))) })));

export const template = id => TEMPLATES.find(t => t.id === id) ?? null;
