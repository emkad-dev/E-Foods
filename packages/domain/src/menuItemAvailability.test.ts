/**
 * Run with: node --test --experimental-strip-types packages/domain/src/menuItemAvailability.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  formatBackAtLabel,
  formatLagosTime,
  getMenuItemBackAt,
  getMenuItemBackAtLabel,
  isMenuItemSoldOut,
  sortSoldOutLast,
} from './menuItemAvailability.ts';

// 12:00 UTC = 13:00 in Lagos.
const NOW = new Date('2026-11-21T12:00:00.000Z');
const PAST = '2026-11-21T11:00:00.000Z';
const FUTURE = '2026-11-21T14:00:00.000Z';

test('isMenuItemSoldOut mirrors the server rule', () => {
  assert.equal(isMenuItemSoldOut({}, NOW), false);
  assert.equal(isMenuItemSoldOut({ isAvailable: true }, NOW), false);
  assert.equal(isMenuItemSoldOut({ isAvailable: false }, NOW), true);
  // Manual off ignores any timestamp, past or future.
  assert.equal(isMenuItemSoldOut({ isAvailable: false, unavailableUntil: PAST }, NOW), true);
  assert.equal(isMenuItemSoldOut({ isAvailable: true, unavailableUntil: FUTURE }, NOW), true);
  assert.equal(isMenuItemSoldOut({ isAvailable: true, unavailableUntil: PAST }, NOW), false);
  assert.equal(isMenuItemSoldOut({ unavailableUntil: 'not a date' }, NOW), false);
  assert.equal(isMenuItemSoldOut({ unavailableUntil: '' }, NOW), false);
  assert.equal(isMenuItemSoldOut(null, NOW), true);
});

test('isMenuItemSoldOut treats the exact until instant as back on', () => {
  assert.equal(isMenuItemSoldOut({ unavailableUntil: NOW.toISOString() }, NOW), false);
});

test('getMenuItemBackAt only answers for the timed form', () => {
  assert.equal(getMenuItemBackAt({ isAvailable: false, unavailableUntil: FUTURE }, NOW), null);
  assert.equal(getMenuItemBackAt({ isAvailable: true, unavailableUntil: PAST }, NOW), null);
  assert.equal(getMenuItemBackAt({}, NOW), null);
  assert.equal(getMenuItemBackAt({ unavailableUntil: FUTURE }, NOW)?.toISOString(), FUTURE);
});

test('formatLagosTime shows WAT (UTC+1), 24-hour', () => {
  assert.equal(formatLagosTime(new Date('2026-11-21T10:00:00.000Z')), '11:00');
  assert.equal(formatLagosTime(new Date('2026-11-21T23:30:00.000Z')), '00:30');
  assert.equal(formatLagosTime(new Date('2026-11-21T07:05:00.000Z')), '08:05');
});

test('formatBackAtLabel: today, tomorrow, and further out by Lagos calendar day', () => {
  assert.equal(formatBackAtLabel(new Date('2026-11-21T14:00:00.000Z'), NOW), 'Back at 15:00');
  // 23:30 UTC on the 21st is 00:30 on the 22nd in Lagos: tomorrow, not today.
  assert.equal(formatBackAtLabel(new Date('2026-11-21T23:30:00.000Z'), NOW), 'Back tomorrow at 00:30');
  assert.equal(formatBackAtLabel(new Date('2026-11-22T07:00:00.000Z'), NOW), 'Back tomorrow at 08:00');
  // 2026-11-25 is a Wednesday.
  assert.equal(formatBackAtLabel(new Date('2026-11-25T07:00:00.000Z'), NOW), 'Back Wed at 08:00');
});

test('formatBackAtLabel uses the Lagos day for "now" too', () => {
  // 23:30 UTC on the 21st is already the 22nd in Lagos, so 08:00 on the 22nd is today.
  const lateNow = new Date('2026-11-21T23:30:00.000Z');
  assert.equal(formatBackAtLabel(new Date('2026-11-22T07:00:00.000Z'), lateNow), 'Back at 08:00');
});

test('getMenuItemBackAtLabel is null when there is no time to promise', () => {
  assert.equal(getMenuItemBackAtLabel({ isAvailable: false }, NOW), null);
  assert.equal(getMenuItemBackAtLabel({}, NOW), null);
  assert.equal(getMenuItemBackAtLabel({ unavailableUntil: FUTURE }, NOW), 'Back at 15:00');
});

test('sortSoldOutLast keeps each group in its original order', () => {
  const items = [
    { id: 'a', isAvailable: false },
    { id: 'b' },
    { id: 'c', unavailableUntil: FUTURE },
    { id: 'd', unavailableUntil: PAST },
    { id: 'e', isAvailable: true },
  ];

  assert.deepEqual(
    sortSoldOutLast(items, NOW).map((item) => item.id),
    ['b', 'd', 'e', 'a', 'c']
  );
  // Does not mutate the input.
  assert.deepEqual(items.map((item) => item.id), ['a', 'b', 'c', 'd', 'e']);
});
