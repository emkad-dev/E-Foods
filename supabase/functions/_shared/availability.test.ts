import { assertEquals } from 'jsr:@std/assert';
import {
  isMenuItemAvailable,
  isStorePaused,
  MAX_MENU_ITEM_UNAVAILABLE_MS,
  normalizeSavedMenuItemAvailability,
  resolveMenuItemAvailabilityWrite,
} from './availability.ts';
import { MAX_SOLD_OUT_WINDOW_MS } from '../../../packages/domain/src/menuItemAvailability.ts';

const NOW = new Date('2026-08-21T12:00:00.000Z');
const PAST = '2026-08-21T11:00:00.000Z';
const FUTURE = '2026-08-21T13:00:00.000Z';

// --- isMenuItemAvailable ---

Deno.test('isMenuItemAvailable: available with no fields set', () => {
  assertEquals(isMenuItemAvailable({}, NOW), true);
});

Deno.test('isMenuItemAvailable: available when isAvailable is explicitly true', () => {
  assertEquals(isMenuItemAvailable({ isAvailable: true }, NOW), true);
});

Deno.test('isMenuItemAvailable: manual off (isAvailable=false, no unavailableUntil) stays unavailable', () => {
  assertEquals(isMenuItemAvailable({ isAvailable: false }, NOW), false);
});

Deno.test('isMenuItemAvailable: manual off is not undone by a PAST unavailableUntil', () => {
  // The manual, indefinite form ignores unavailableUntil entirely — it only
  // resumes when a partner explicitly flips isAvailable back to true.
  assertEquals(isMenuItemAvailable({ isAvailable: false, unavailableUntil: PAST }, NOW), false);
});

Deno.test('isMenuItemAvailable: timed off in the FUTURE is unavailable', () => {
  assertEquals(isMenuItemAvailable({ isAvailable: true, unavailableUntil: FUTURE }, NOW), false);
});

Deno.test('isMenuItemAvailable: timed off in the PAST has auto-resumed to available', () => {
  assertEquals(isMenuItemAvailable({ isAvailable: true, unavailableUntil: PAST }, NOW), true);
});

Deno.test('isMenuItemAvailable: unavailableUntil exactly equal to now has resumed (strict > comparison)', () => {
  assertEquals(isMenuItemAvailable({ unavailableUntil: NOW.toISOString() }, NOW), true);
});

Deno.test('isMenuItemAvailable: a malformed unavailableUntil string never suppresses availability', () => {
  assertEquals(isMenuItemAvailable({ unavailableUntil: 'not-a-date' }, NOW), true);
});

Deno.test('isMenuItemAvailable: a non-string unavailableUntil is ignored', () => {
  assertEquals(isMenuItemAvailable({ unavailableUntil: 12345 }, NOW), true);
});

Deno.test('isMenuItemAvailable: null/undefined item is unavailable', () => {
  assertEquals(isMenuItemAvailable(null, NOW), false);
  assertEquals(isMenuItemAvailable(undefined, NOW), false);
});

Deno.test('isMenuItemAvailable: a non-boolean isAvailable is treated as available (matches isAvailable !== false convention)', () => {
  assertEquals(isMenuItemAvailable({ isAvailable: 'nope' as unknown }, NOW), true);
});

// --- isStorePaused ---

Deno.test('isStorePaused: not paused with no pausedUntil', () => {
  assertEquals(isStorePaused({}, NOW), false);
});

Deno.test('isStorePaused: paused when pausedUntil is in the FUTURE', () => {
  assertEquals(isStorePaused({ pausedUntil: FUTURE }, NOW), true);
});

Deno.test('isStorePaused: pause has expired (auto-resumed) once pausedUntil is in the PAST', () => {
  assertEquals(isStorePaused({ pausedUntil: PAST }, NOW), false);
});

Deno.test('isStorePaused: pausedUntil exactly equal to now has resumed (strict > comparison)', () => {
  assertEquals(isStorePaused({ pausedUntil: NOW.toISOString() }, NOW), false);
});

Deno.test('isStorePaused: a malformed pausedUntil never pauses the store', () => {
  assertEquals(isStorePaused({ pausedUntil: 'garbage' }, NOW), false);
});

Deno.test('isStorePaused: null restaurant is not paused', () => {
  assertEquals(isStorePaused(null, NOW), false);
});

// --- resolveMenuItemAvailabilityWrite ---

Deno.test('resolveMenuItemAvailabilityWrite: turning on clears both fields', () => {
  assertEquals(
    resolveMenuItemAvailabilityWrite({ isAvailable: true, unavailableUntil: FUTURE }, NOW),
    { ok: true, value: { isAvailable: true, unavailableUntil: null } }
  );
});

Deno.test('resolveMenuItemAvailabilityWrite: off with no until is the manual form', () => {
  assertEquals(
    resolveMenuItemAvailabilityWrite({ isAvailable: false }, NOW),
    { ok: true, value: { isAvailable: false, unavailableUntil: null } }
  );
  assertEquals(
    resolveMenuItemAvailabilityWrite({ isAvailable: false, unavailableUntil: '  ' }, NOW),
    { ok: true, value: { isAvailable: false, unavailableUntil: null } }
  );
});

Deno.test('resolveMenuItemAvailabilityWrite: off until T stores the TIMED form (isAvailable true)', () => {
  const result = resolveMenuItemAvailabilityWrite({ isAvailable: false, unavailableUntil: FUTURE }, NOW);
  assertEquals(result, { ok: true, value: { isAvailable: true, unavailableUntil: FUTURE } });
  // The stored write is unavailable now and auto-resumes once T passes.
  if (result.ok) {
    assertEquals(isMenuItemAvailable(result.value, NOW), false);
    assertEquals(isMenuItemAvailable(result.value, new Date('2026-08-21T13:00:01.000Z')), true);
  }
});

Deno.test('resolveMenuItemAvailabilityWrite: normalises the timestamp to ISO UTC', () => {
  assertEquals(
    resolveMenuItemAvailabilityWrite({ isAvailable: false, unavailableUntil: '2026-08-22T08:00:00+01:00' }, NOW),
    { ok: true, value: { isAvailable: true, unavailableUntil: '2026-08-22T07:00:00.000Z' } }
  );
});

Deno.test('resolveMenuItemAvailabilityWrite: rejects malformed, past and now', () => {
  assertEquals(resolveMenuItemAvailabilityWrite({ isAvailable: false, unavailableUntil: 'soon' }, NOW).ok, false);
  assertEquals(resolveMenuItemAvailabilityWrite({ isAvailable: false, unavailableUntil: PAST }, NOW).ok, false);
  assertEquals(
    resolveMenuItemAvailabilityWrite({ isAvailable: false, unavailableUntil: NOW.toISOString() }, NOW).ok,
    false
  );
});

Deno.test('resolveMenuItemAvailabilityWrite: caps the window at 7 days (plus clock grace)', () => {
  const sevenDays = new Date(NOW.getTime() + MAX_MENU_ITEM_UNAVAILABLE_MS).toISOString();
  const sevenDaysAndAnHour = new Date(NOW.getTime() + MAX_MENU_ITEM_UNAVAILABLE_MS + 60 * 60 * 1000).toISOString();
  assertEquals(resolveMenuItemAvailabilityWrite({ isAvailable: false, unavailableUntil: sevenDays }, NOW).ok, true);
  assertEquals(
    resolveMenuItemAvailabilityWrite({ isAvailable: false, unavailableUntil: sevenDaysAndAnHour }, NOW).ok,
    false
  );
});

// --- normalizeSavedMenuItemAvailability ---

Deno.test('normalizeSavedMenuItemAvailability: a full-menu save keeps a live timed window', () => {
  assertEquals(
    normalizeSavedMenuItemAvailability({ isAvailable: true, unavailableUntil: FUTURE }, NOW),
    { isAvailable: true, unavailableUntil: FUTURE }
  );
});

Deno.test('normalizeSavedMenuItemAvailability: drops an expired or malformed window on an available item', () => {
  assertEquals(
    normalizeSavedMenuItemAvailability({ isAvailable: true, unavailableUntil: PAST }, NOW),
    { isAvailable: true, unavailableUntil: null }
  );
  assertEquals(
    normalizeSavedMenuItemAvailability({ unavailableUntil: 'garbage' }, NOW),
    { isAvailable: true, unavailableUntil: null }
  );
});

Deno.test('normalizeSavedMenuItemAvailability: manual off is kept as sent', () => {
  assertEquals(normalizeSavedMenuItemAvailability({ isAvailable: false }, NOW), {
    isAvailable: false,
    unavailableUntil: null,
  });
  assertEquals(normalizeSavedMenuItemAvailability({ isAvailable: false, unavailableUntil: PAST }, NOW), {
    isAvailable: false,
    unavailableUntil: PAST,
  });
});

Deno.test('normalizeSavedMenuItemAvailability: drops a window beyond the 7-day cap (plus grace)', () => {
  const sevenDays = new Date(NOW.getTime() + MAX_MENU_ITEM_UNAVAILABLE_MS).toISOString();
  const tooFar = new Date(NOW.getTime() + MAX_MENU_ITEM_UNAVAILABLE_MS + 60 * 60 * 1000).toISOString();
  assertEquals(normalizeSavedMenuItemAvailability({ isAvailable: true, unavailableUntil: sevenDays }, NOW), {
    isAvailable: true,
    unavailableUntil: sevenDays,
  });
  assertEquals(normalizeSavedMenuItemAvailability({ isAvailable: true, unavailableUntil: tooFar }, NOW), {
    isAvailable: true,
    unavailableUntil: null,
  });
});

Deno.test('MAX_MENU_ITEM_UNAVAILABLE_MS matches the app-side cap and is 7 days', () => {
  assertEquals(MAX_MENU_ITEM_UNAVAILABLE_MS, MAX_SOLD_OUT_WINDOW_MS);
  assertEquals(MAX_MENU_ITEM_UNAVAILABLE_MS, 7 * 24 * 60 * 60 * 1000);
});
