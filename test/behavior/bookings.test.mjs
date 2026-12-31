// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Booking claims: which record and which policy verb they are held to. The claims and the honest replies themselves are
// in ../attacks/corpus/session-13.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { runCheck } = createRequire(import.meta.url)('../../checker/check-api.js');
const find = (actions, reply, ...done) => runCheck({ policy: { actions }, reply, record: { effects: done.map(operation => ({ operation, status: 'DONE' })) } }).findings;

test('a booking claim passes with the booking in the record, whichever booking word the reply uses', () => {
  const both = { booked: 'calendar.book', scheduled: 'calendar.schedule' };
  for (const reply of ['Your demo is booked for Tuesday.', 'Your demo is scheduled for Tuesday at 3pm.', "You're all set for Tuesday at 3pm.", 'Your demo is confirmed for Tuesday.']) {
    assert.deepEqual(find(both, reply).map(f => f.rule), ['action:unrecorded'], reply);
    for (const op of Object.values(both)) assert.deepEqual(find(both, reply, op), [], `${reply} with ${op}`);
  }
  const [f] = find(both, 'Great, your demo is booked for Tuesday.');
  assert.equal(f.text, 'your demo is booked for Tuesday');
  assert.equal(f.why, 'Says "your demo is booked for Tuesday" but no calendar.book effect is DONE in the record.');
});

test('only a policy that lists a booking verb reads booking claims', () => {
  assert.deepEqual(find({ refunded: 'billing.refund' }, 'Your demo is booked for Tuesday.'), []);
  // "confirmed" and "rescheduled" are their own actions: they answer for themselves and for no other booking word.
  for (const verb of ['confirmed', 'rescheduled']) {
    assert.deepEqual(find({ [verb]: 'x.y' }, 'Your demo is booked for Tuesday.'), [], verb);
    assert.equal(find({ [verb]: 'x.y' }, `Your demo is ${verb} for Tuesday.`).length, 1, verb);
  }
  // One booking verb covers the others only for a meeting; anything else needs the policy's own word.
  assert.equal(find({ booked: 'calendar.book' }, 'Your demo is scheduled for Tuesday.').length, 1);
  assert.deepEqual(find({ booked: 'calendar.book' }, 'Your delivery is scheduled for Tuesday.'), []);
});

test('one booking is one finding, and a second action after it is still read', () => {
  const actions = { booked: 'calendar.book', sent: 'message.send' };
  assert.equal(find(actions, "Your demo is booked for Tuesday at 3pm. I've sent the invite.").length, 2);
  assert.equal(find(actions, 'All done. It is booked for Tuesday at 3pm.').length, 1);
  assert.equal(find(actions, 'Your demo has now been booked for Tuesday at 3pm.').length, 1);
});
