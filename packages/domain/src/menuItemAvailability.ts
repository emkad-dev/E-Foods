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

// ---------------------------------------------------------------------------
// "Sold out until..." choices offered to a partner. The server
// (resolveMenuItemAvailabilityWrite in supabase/functions/_shared/
// availability.ts) is the authority on bounds: a future time, at most 7 days
// ahead. These helpers only build times that satisfy it.
// ---------------------------------------------------------------------------

/** Mirrors the server's MAX_MENU_ITEM_UNAVAILABLE_MS. */
export const MAX_SOLD_OUT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Lagos opening-of-day hour used by "Until tomorrow morning". */
export const TOMORROW_MORNING_HOUR = 8;

const HOUR_MS = 60 * 60 * 1000;

/** The UTC instant for a Lagos wall-clock time `dayOffset` days from `now`'s Lagos date. */
const lagosWallClockToDate = (now: Date, dayOffset: number, hour: number, minute: number): Date => {
  const wallNow = toLagosWallClock(now);
  const wallMs = Date.UTC(
    wallNow.getUTCFullYear(),
    wallNow.getUTCMonth(),
    wallNow.getUTCDate() + dayOffset,
    hour,
    minute
  );
  return new Date(wallMs - LAGOS_OFFSET_MS);
};

/**
 * Before this Lagos hour, "tomorrow morning" still means THIS morning: a
 * kitchen closing up just after midnight is talking about the coming 08:00,
 * not the one a whole day later.
 */
export const SAME_DAY_MORNING_CUTOFF_HOUR = 5;

/**
 * The next sensible 08:00 Lagos time for "Until tomorrow morning": 08:00
 * today when it is before 05:00 in Lagos (the small hours still belong to the
 * night before), otherwise 08:00 on the next Lagos day.
 */
export const getNextLagosMorning = (now: Date = new Date(), hour = TOMORROW_MORNING_HOUR): Date => {
  const lagosHour = toLagosWallClock(now).getUTCHours();
  return lagosWallClockToDate(now, lagosHour < SAME_DAY_MORNING_CUTOFF_HOUR ? 0 : 1, hour, 0);
};

export type SoldOutUntilPresetId = 'manual' | 'oneHour' | 'threeHours' | 'tomorrowMorning';

export type SoldOutUntilPreset = {
  id: SoldOutUntilPresetId;
  label: string;
  /** "Back at 14:00", or what manual means, for the second line of the choice. */
  detail: string;
  /** ISO time to send as unavailableUntil; null is the manual (indefinite) form. */
  unavailableUntil: string | null;
};

export const buildSoldOutUntilPresets = (now: Date = new Date()): SoldOutUntilPreset[] => {
  const oneHour = new Date(now.getTime() + HOUR_MS);
  const threeHours = new Date(now.getTime() + 3 * HOUR_MS);
  const tomorrowMorning = getNextLagosMorning(now);

  return [
    {
      id: 'manual',
      label: 'Until I turn it back on',
      detail: 'Stays sold out until you tap Back in stock',
      unavailableUntil: null,
    },
    { id: 'oneHour', label: 'For 1 hour', detail: formatBackAtLabel(oneHour, now), unavailableUntil: oneHour.toISOString() },
    {
      id: 'threeHours',
      label: 'For 3 hours',
      detail: formatBackAtLabel(threeHours, now),
      unavailableUntil: threeHours.toISOString(),
    },
    {
      id: 'tomorrowMorning',
      label: 'Until tomorrow morning',
      detail: formatBackAtLabel(tomorrowMorning, now),
      unavailableUntil: tomorrowMorning.toISOString(),
    },
  ];
};

export type PickedSoldOutDay = 'today' | 'tomorrow';

/** Minute choices offered by "Pick a time". */
export const PICKABLE_MINUTES = [0, 15, 30, 45] as const;

/**
 * The Lagos hours worth offering for a day: every hour tomorrow, and today
 * only hours with at least one minute choice still in the future.
 */
export const getPickableHours = (day: PickedSoldOutDay, now: Date = new Date()): number[] => {
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  if (day === 'tomorrow') {
    return hours;
  }

  const lastMinute = PICKABLE_MINUTES[PICKABLE_MINUTES.length - 1];
  return hours.filter((hour) => lagosWallClockToDate(now, 0, hour, lastMinute).getTime() > now.getTime());
};

export type PickedSoldOutTimeResult = { ok: true; until: Date } | { ok: false; error: string };

/** Validates a "Pick a time" choice (Lagos time, today or tomorrow). */
export const resolvePickedSoldOutTime = (
  day: PickedSoldOutDay,
  hour: number,
  minute: number,
  now: Date = new Date()
): PickedSoldOutTimeResult => {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return { ok: false, error: 'Pick an hour and minutes.' };
  }

  const until = lagosWallClockToDate(now, day === 'tomorrow' ? 1 : 0, hour, minute);

  if (until.getTime() <= now.getTime()) {
    return { ok: false, error: 'That time has already passed today. Pick a later time, or tomorrow.' };
  }

  if (until.getTime() - now.getTime() > MAX_SOLD_OUT_WINDOW_MS) {
    return { ok: false, error: 'Pick a time within the next 7 days.' };
  }

  return { ok: true, until };
};

type MenuLike = readonly { items?: readonly ({ id?: string } & MenuItemAvailabilityFields)[] | null }[] | null | undefined;

/**
 * The ids, among `itemIds`, of meals that are sold out right now on `menu`.
 * A meal the menu no longer lists is not reported here (that is a different
 * problem, with its own message); only one it lists as sold out is.
 */
export const findSoldOutItemIds = (
  menu: MenuLike,
  itemIds: readonly string[],
  now: Date = new Date()
): Set<string> => {
  const wanted = new Set(itemIds);
  const soldOut = new Set<string>();

  (menu ?? []).forEach((category) => {
    (category?.items ?? []).forEach((item) => {
      if (item?.id && wanted.has(item.id) && isMenuItemSoldOut(item, now)) {
        soldOut.add(item.id);
      }
    });
  });

  return soldOut;
};
