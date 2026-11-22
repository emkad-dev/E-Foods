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
  buildSoldOutUntilPresets,
  getNextLagosMorning,
  getPickableHours,
  MAX_SOLD_OUT_WINDOW_MS,
  resolvePickedSoldOutTime,
  findSoldOutItemIds,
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

// --- "Sold out until..." choices ---

test('getNextLagosMorning is the next sensible 08:00 Lagos (07:00 UTC)', () => {
  // 13:00 Lagos on the 21st -> 08:00 Lagos on the 22nd.
  assert.equal(getNextLagosMorning(NOW).toISOString(), '2026-11-22T07:00:00.000Z');
  // 00:30 Lagos on the 22nd (23:30 UTC on the 21st) -> 08:00 that same morning.
  assert.equal(getNextLagosMorning(new Date('2026-11-21T23:30:00.000Z')).toISOString(), '2026-11-22T07:00:00.000Z');
  // 04:59 Lagos on the 22nd -> still this morning.
  assert.equal(getNextLagosMorning(new Date('2026-11-22T03:59:00.000Z')).toISOString(), '2026-11-22T07:00:00.000Z');
  // 05:00 Lagos on the 22nd -> the cutoff: the next day's 08:00.
  assert.equal(getNextLagosMorning(new Date('2026-11-22T04:00:00.000Z')).toISOString(), '2026-11-23T07:00:00.000Z');
  // 23:30 Lagos on the 21st (22:30 UTC) -> 08:00 on the 22nd.
  assert.equal(getNextLagosMorning(new Date('2026-11-21T22:30:00.000Z')).toISOString(), '2026-11-22T07:00:00.000Z');
  // 22:59 UTC is still the 21st in Lagos (23:59) -> the 22nd.
  assert.equal(getNextLagosMorning(new Date('2026-11-21T22:59:00.000Z')).toISOString(), '2026-11-22T07:00:00.000Z');
  // Month and year rollover.
  assert.equal(getNextLagosMorning(new Date('2026-12-31T12:00:00.000Z')).toISOString(), '2027-01-01T07:00:00.000Z');
});

test('buildSoldOutUntilPresets offers the four owner-approved choices', () => {
  const presets = buildSoldOutUntilPresets(NOW);

  assert.deepEqual(
    presets.map((preset) => [preset.id, preset.label, preset.unavailableUntil]),
    [
      ['manual', 'Until I turn it back on', null],
      ['oneHour', 'For 1 hour', '2026-11-21T13:00:00.000Z'],
      ['threeHours', 'For 3 hours', '2026-11-21T15:00:00.000Z'],
      ['tomorrowMorning', 'Until tomorrow morning', '2026-11-22T07:00:00.000Z'],
    ]
  );
  assert.equal(presets[1].detail, 'Back at 14:00');
  assert.equal(presets[3].detail, 'Back tomorrow at 08:00');
});

test('every timed preset is inside the server bounds', () => {
  buildSoldOutUntilPresets(NOW)
    .filter((preset) => preset.unavailableUntil)
    .forEach((preset) => {
      const deltaMs = Date.parse(preset.unavailableUntil as string) - NOW.getTime();
      assert.ok(deltaMs > 0 && deltaMs <= MAX_SOLD_OUT_WINDOW_MS, preset.id);
    });
});

test('resolvePickedSoldOutTime: Lagos time today or tomorrow, never the past', () => {
  const today = resolvePickedSoldOutTime('today', 18, 30, NOW);
  assert.equal(today.ok && today.until.toISOString(), '2026-11-21T17:30:00.000Z');

  const tomorrow = resolvePickedSoldOutTime('tomorrow', 9, 0, NOW);
  assert.equal(tomorrow.ok && tomorrow.until.toISOString(), '2026-11-22T08:00:00.000Z');

  // 13:00 Lagos is now: not in the future.
  assert.equal(resolvePickedSoldOutTime('today', 13, 0, NOW).ok, false);
  assert.equal(resolvePickedSoldOutTime('today', 9, 0, NOW).ok, false);
  assert.equal(resolvePickedSoldOutTime('today', 13, 15, NOW).ok, true);
  assert.equal(resolvePickedSoldOutTime('today', 24, 0, NOW).ok, false);
  assert.equal(resolvePickedSoldOutTime('today', 10, 75, NOW).ok, false);
});

test('getPickableHours drops hours already gone today and keeps all of tomorrow', () => {
  // 13:00 Lagos: 13 still has :15/:30/:45 ahead.
  assert.deepEqual(getPickableHours('today', NOW), [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
  // 13:50 Lagos: the 13:45 slot has gone.
  assert.equal(getPickableHours('today', new Date('2026-11-21T12:50:00.000Z'))[0], 14);
  assert.equal(getPickableHours('tomorrow', NOW).length, 24);
  // 23:50 Lagos: nothing left today.
  assert.deepEqual(getPickableHours('today', new Date('2026-11-21T22:50:00.000Z')), []);
});

test('findSoldOutItemIds reports only listed meals that are sold out now', () => {
  const menu = [
    {
      items: [
        { id: 'a' },
        { id: 'b', isAvailable: false },
        { id: 'c', unavailableUntil: FUTURE },
        { id: 'd', unavailableUntil: PAST },
      ],
    },
    { items: null },
  ];

  assert.deepEqual([...findSoldOutItemIds(menu, ['a', 'b', 'c', 'd', 'gone'], NOW)].sort(), ['b', 'c']);
  // Only the ids asked about.
  assert.deepEqual([...findSoldOutItemIds(menu, ['a', 'c'], NOW)], ['c']);
  assert.equal(findSoldOutItemIds(undefined, ['a'], NOW).size, 0);
});
