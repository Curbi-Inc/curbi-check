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
