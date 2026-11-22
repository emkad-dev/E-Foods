// Task 16 (F2): the two availability predicates every consumer that decides
// whether a menu item or a restaurant can be ordered from MUST share.
//
// Auto-resume is TIME-BASED AT READ TIME, not a drainer sweep. An item/store
// marked unavailable with an `unavailableUntil`/`pausedUntil` timestamp is
// simply unavailable while `now <= until`, and available again the instant
// `now > until` — no write, no cron, no sweep flips a boolean back. This is
// raceless by construction: there is no "resume" transition to race, because
// nothing is ever compare-and-swapped back to available. Two concurrent
// readers a millisecond apart around the boundary just independently compute
// the same answer from the same wall clock read, which is the only
// "race" a pure function of `now` can have, and it is harmless: both readers
// see a consistent world, and the true wallclock crossing itself is the
// resume event, not any particular reader's observation of it. A boolean
// flag flipped by a sweep would instead need a compare-and-swap (like
// `ebuy_escalate_unaccepted_order`'s pattern) to avoid a stale write racing a
// partner's own manual re-enable — time-based avoids that class of race
// entirely by never writing on resume.
//
// `isAvailable=false` with no `unavailableUntil` (or an absent/past one) is
// the indefinite, MANUAL form: it stays off until the partner explicitly
// flips it back — no timestamp ever resurrects it on its own. Setting
// `unavailableUntil` to a future timestamp is the TIMED form: it auto-resumes
// the instant `now` passes that timestamp, independent of `isAvailable`.
//
// Every consumer that answers "can a customer order this right now" —
// the catalog card/list filter (public-catalog/catalog.ts's
// hasAvailableMenuItem), the deprecated customerGetPublishedRestaurants alias
// (relies on the client mirror in apps/customer/src/utils/
// restaurantAvailability.ts agreeing with the same rule), and
// placeCustomerOrder's server-side item/store rejection
// (_shared/domains/orders.ts) — imports these two functions rather than
// reimplementing the boolean/timestamp logic locally. A restaurant hidden
// from the list but orderable at checkout (or vice versa) is exactly the bug
// class this file exists to close off; see the drift test in
// public-catalog/catalog.test.ts that fails if the list filter and the
// placement check ever disagree on the same item.

import { MAX_SOLD_OUT_WINDOW_MS } from '../../../packages/domain/src/menuItemAvailability.ts';

export type MenuItemAvailabilityInput = {
  isAvailable?: unknown;
  unavailableUntil?: unknown;
};

export type StorePauseInput = {
  pausedUntil?: unknown;
};

/**
 * `until` must be a string that `Date.parse` accepts; anything else (absent,
 * not a string, unparsable) is treated as "no timed-unavailable window" so a
 * malformed value never accidentally hides an item/restaurant forever.
 */
const isFutureTimestamp = (value: unknown, now: Date): boolean => {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }

  const parsedMs = Date.parse(value);
  if (Number.isNaN(parsedMs)) {
    return false;
  }

  return parsedMs > now.getTime();
};

/**
 * True when a customer can order this menu item right now.
 *
 * Unavailable when EITHER:
 *   - `isAvailable === false` (the manual, indefinite off-switch — stays off
 *     until a partner flips it back, no matter what `unavailableUntil` says), OR
 *   - `unavailableUntil` is set to a timestamp still in the future (the timed
 *     form — auto-resumes the moment `now` passes it, with no write).
 *
 * A missing/non-boolean `isAvailable` defaults to available (matches the
 * pre-Task-16 `isAvailable !== false` convention throughout this codebase),
 * and a past/absent/malformed `unavailableUntil` never suppresses
 * availability on its own.
 */
export const isMenuItemAvailable = (
  item: MenuItemAvailabilityInput | null | undefined,
  now: Date = new Date()
): boolean => {
  if (!item) {
    return false;
  }

  if (item.isAvailable === false) {
    return false;
  }

  return !isFutureTimestamp(item.unavailableUntil, now);
};

/**
 * Longest timed sold-out window a partner can set (the app offers
 * today/tomorrow). Imported from the shared domain module the partner app
 * builds its choices from, so the two cannot drift apart.
 */
export const MAX_MENU_ITEM_UNAVAILABLE_MS = MAX_SOLD_OUT_WINDOW_MS;
// A request built on a phone whose clock runs a little fast must not bounce
// off the 7-day ceiling it was offered against.
const UNAVAILABLE_UNTIL_CLOCK_GRACE_MS = 5 * 60 * 1000;

export type MenuItemAvailabilityWrite = {
  isAvailable: boolean;
  unavailableUntil: string | null;
};

export type MenuItemAvailabilityWriteResult =
  | { ok: true; value: MenuItemAvailabilityWrite }
  | { ok: false; error: string };

/**
 * What partnerSetMenuItemAvailability stores for a request.
 *
 *   - turning ON  -> { isAvailable: true,  unavailableUntil: null } (clears both)
 *   - OFF, no until -> { isAvailable: false, unavailableUntil: null } (manual)
 *   - OFF until T   -> { isAvailable: TRUE,  unavailableUntil: T }   (timed)
 *
 * The timed form deliberately stores isAvailable TRUE: isMenuItemAvailable
 * lets `isAvailable === false` win over any timestamp, so storing false + T
 * (what this action used to do) made a "sold out for an hour" meal sold out
 * for good. T must parse, be in the future, and be at most 7 days ahead; it is
 * stored normalised to ISO-8601 UTC.
 */
export const resolveMenuItemAvailabilityWrite = (
  input: { isAvailable: boolean; unavailableUntil?: unknown },
  now: Date = new Date()
): MenuItemAvailabilityWriteResult => {
  if (input.isAvailable) {
    return { ok: true, value: { isAvailable: true, unavailableUntil: null } };
  }

  const rawUntil = typeof input.unavailableUntil === 'string' ? input.unavailableUntil.trim() : '';
  if (!rawUntil) {
    return { ok: true, value: { isAvailable: false, unavailableUntil: null } };
  }

  const untilMs = Date.parse(rawUntil);
  if (Number.isNaN(untilMs)) {
    return { ok: false, error: 'unavailableUntil must be a valid date/time.' };
  }
  if (untilMs <= now.getTime()) {
    return { ok: false, error: 'unavailableUntil must be in the future.' };
  }
  if (untilMs > now.getTime() + MAX_MENU_ITEM_UNAVAILABLE_MS + UNAVAILABLE_UNTIL_CLOCK_GRACE_MS) {
    return { ok: false, error: 'A meal can be marked sold out for at most 7 days. Use "until I turn it back on" for longer.' };
  }

  return { ok: true, value: { isAvailable: true, unavailableUntil: new Date(untilMs).toISOString() } };
};

/**
 * The availability fields a full-menu save (upsertPartnerRestaurantMenu)
 * stores for one item. Every save round-trips the WHOLE menu, so this must
 * carry a DIFFERENT item's live timed window through untouched: an available
 * item keeps a still-future unavailableUntil (the timed form) and drops an
 * expired, malformed or over-7-day one; a manually-off item keeps whatever it had, which
 * isMenuItemAvailable ignores anyway.
 */
export const normalizeSavedMenuItemAvailability = (
  item: { isAvailable?: unknown; unavailableUntil?: unknown },
  now: Date = new Date()
): MenuItemAvailabilityWrite => {
  const isAvailable = item.isAvailable !== false;
  const rawUntil = typeof item.unavailableUntil === 'string' ? item.unavailableUntil.trim() : '';

  if (!isAvailable) {
    return { isAvailable, unavailableUntil: rawUntil || null };
  }

  // Same ceiling as the single-item action: a window further out than 7 days
  // (plus clock grace) could only come from a hand-built request, so it is
  // dropped rather than letting a full-menu save smuggle in a long hide.
  const untilMs = isFutureTimestamp(rawUntil, now) ? Date.parse(rawUntil) : null;
  const withinCap =
    untilMs !== null && untilMs <= now.getTime() + MAX_MENU_ITEM_UNAVAILABLE_MS + UNAVAILABLE_UNTIL_CLOCK_GRACE_MS;

  return {
    isAvailable,
    unavailableUntil: withinCap ? new Date(untilMs as number).toISOString() : null,
  };
};

/**
 * True when the restaurant itself is paused right now — `pausedUntil` is set
 * to a timestamp still in the future. Unset, past, or malformed `pausedUntil`
 * means not paused; there is no separate manual/indefinite pause form (Task
 * 16's `partnerSetStorePause` always requires an until when pausing).
 */
export const isStorePaused = (restaurant: StorePauseInput | null | undefined, now: Date = new Date()): boolean => {
  if (!restaurant) {
    return false;
  }

  return isFutureTimestamp(restaurant.pausedUntil, now);
};
