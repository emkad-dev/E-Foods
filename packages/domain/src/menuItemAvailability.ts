/**
 * Display rules for a sold-out menu item, shared by the customer and partner
 * apps.
 *
 * This is a DISPLAY mirror of supabase/functions/_shared/availability.ts's
 * isMenuItemAvailable. The server stays the source of truth: placeCustomerOrder
 * refuses a sold-out item whatever a screen shows. The two must still agree, or
 * a meal would look orderable and then fail at checkout (or look sold out while
 * it can be ordered).
 *
 * Two stored forms:
 *   - manual:  isAvailable === false. Off until the partner turns it back on;
 *              any unavailableUntil is ignored.
 *   - timed:   isAvailable !== false and unavailableUntil in the future. Comes
 *              back on its own the moment that time passes, with no write.
 *
 * Times are shown in Lagos time (WAT, UTC+1 all year, no daylight saving), the
 * restaurants' own clock, by shifting the UTC fields rather than through Intl,
 * which does not reliably honour `timeZone` on every Hermes build.
 */

export const LAGOS_OFFSET_MS = 60 * 60 * 1000;

export type MenuItemAvailabilityFields = {
  isAvailable?: boolean | null;
  unavailableUntil?: string | null;
};

const parseFutureMs = (value: unknown, now: Date): number | null => {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }

  const parsedMs = Date.parse(value);
  if (Number.isNaN(parsedMs) || parsedMs <= now.getTime()) {
    return null;
  }

  return parsedMs;
};

/** True when a customer cannot order this item right now. */
export const isMenuItemSoldOut = (
  item: MenuItemAvailabilityFields | null | undefined,
  now: Date = new Date()
): boolean => {
  if (!item) {
    return true;
  }

  if (item.isAvailable === false) {
    return true;
  }

  return parseFutureMs(item.unavailableUntil, now) !== null;
};

/**
 * When a timed sold-out item comes back on its own, or null when it is
 * available or sold out manually (no time to promise).
 */
export const getMenuItemBackAt = (
  item: MenuItemAvailabilityFields | null | undefined,
  now: Date = new Date()
): Date | null => {
  if (!item || item.isAvailable === false) {
    return null;
  }

  const untilMs = parseFutureMs(item.unavailableUntil, now);
  return untilMs === null ? null : new Date(untilMs);
};

const pad2 = (value: number) => String(value).padStart(2, '0');

/** A Date shifted so its UTC fields read as Lagos wall-clock time. */
const toLagosWallClock = (date: Date) => new Date(date.getTime() + LAGOS_OFFSET_MS);

const lagosDayNumber = (date: Date) => Math.floor(toLagosWallClock(date).getTime() / 86_400_000);

/** "08:00": 24-hour Lagos time. */
export const formatLagosTime = (date: Date): string => {
  const wall = toLagosWallClock(date);
  return `${pad2(wall.getUTCHours())}:${pad2(wall.getUTCMinutes())}`;
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * "Back at 11:00" today, "Back tomorrow at 08:00", or "Back Wed at 08:00"
 * further out (the server caps a timed window at 7 days, so a weekday is
 * never ambiguous).
 */
export const formatBackAtLabel = (backAt: Date, now: Date = new Date()): string => {
  const dayDelta = lagosDayNumber(backAt) - lagosDayNumber(now);
  const time = formatLagosTime(backAt);

  if (dayDelta <= 0) {
    return `Back at ${time}`;
  }

  if (dayDelta === 1) {
    return `Back tomorrow at ${time}`;
  }

  return `Back ${WEEKDAYS[toLagosWallClock(backAt).getUTCDay()]} at ${time}`;
};

/** The badge-adjacent label for an item, or null when it is available or manual. */
export const getMenuItemBackAtLabel = (
  item: MenuItemAvailabilityFields | null | undefined,
  now: Date = new Date()
): string | null => {
  const backAt = getMenuItemBackAt(item, now);
  return backAt ? formatBackAtLabel(backAt, now) : null;
};

/**
 * Available items first, sold-out items after, each group keeping its original
 * (partner-chosen) order. Returns a new array.
 */
export const sortSoldOutLast = <T extends MenuItemAvailabilityFields>(
  items: readonly T[],
  now: Date = new Date()
): T[] => {
  const available: T[] = [];
  const soldOut: T[] = [];

  items.forEach((item) => {
    (isMenuItemSoldOut(item, now) ? soldOut : available).push(item);
  });

  return [...available, ...soldOut];
};
