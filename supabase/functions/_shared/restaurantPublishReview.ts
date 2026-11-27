// The two halves of "is this store visible to customers yet?".
//
// An admin declines to publish an approved restaurant with a reason, the owner
// is told (push + email), fixes it and asks FEASTY to publish, which puts the
// restaurant back in the admin's waiting-to-publish list. Asking is NOT only
// for a store that was sent back: a partner can never publish their own store
// (see resolvePublishedFlag in domains/partner.ts), so asking is their only
// route to being visible at all, and it is valid for any hidden store. Being
// published answers the request and clears both the rejection and the stamp.
//
// Stored on RestaurantApproval (migration 20261122_restaurant_publish_rejection.sql).
// Those columns are read in their OWN query, never through
// RESTAURANT_APPROVAL_COLUMNS: that constant feeds the catalog, order placement
// and every partner read, and one unknown column in it would fail all of them
// if this code ever reached production before the migration did. Reads and the
// publish-path clear treat "column does not exist" as "no rejection".

import { createAuditEntry } from './auditLog.ts';
import { serviceClient } from './client.ts';
import { buildTransactionalEmailHtml, loadUserEmailRecipient, sendTransactionalEmail } from './email.ts';
import { buildNotificationData, notifyUsers } from './notifications.ts';
import { logEdgeEvent } from './observability.ts';
import { broadcastRestaurantsChanged } from './realtime.ts';
import { nowIso, sanitizeText } from './rpc/coercion.ts';
import { ensureRole, type AuthenticatedRequestContext } from './rpc/context.ts';
import type { RpcHandler } from './rpc/registry.ts';
import { fail, json } from './rpc/respond.ts';
import {
  normalizePublishRejectionReason,
  PUBLISH_REJECTION_NEXT_STEP,
  PUBLISH_REJECTION_REASON_MAX_LENGTH,
  toPublishRejection,
  type PublishRejection,
} from '../../../packages/domain/src/publishRejection.ts';

type Handler = RpcHandler<AuthenticatedRequestContext>;

type PublishRejectionRow = {
  publishRejectionReason?: string | null;
  publishRejectedAt?: string | null;
  publishResubmittedAt?: string | null;
  restaurantId: string;
  status?: string | null;
};

const PUBLISH_REJECTION_COLUMNS =
  'restaurantId,status,publishRejectionReason,publishRejectedAt,publishResubmittedAt';

const ALREADY_PUBLISHED_MESSAGE = 'Your store is already visible to customers.';

const MIGRATION_PENDING_MESSAGE =
  'Asking FEASTY to publish needs a database update that has not been applied yet. Contact FEASTY support.';

/** The outstanding request on an approval row, if the owner has made one. */
const toPublishRequestedAt = (row: PublishRejectionRow | null | undefined) => {
  const requestedAt = typeof row?.publishResubmittedAt === 'string' ? row.publishResubmittedAt.trim() : '';
  // A rejection outranks an older request: being sent back puts the ball back
  // in the owner's court, so there is nothing outstanding on FEASTY's side.
  return requestedAt && !toPublishRejection(row) ? requestedAt : null;
};

const PUSH_BODY_MAX_LENGTH = 178;

/**
 * PostgREST's answers for a column it does not know: 42703 from Postgres on a
 * read, PGRST204 from the schema cache on a write. Both mean the migration has
 * not been applied yet.
 */
const isMissingColumnError = (error: { code?: string | null; message?: string | null } | null) =>
  Boolean(error) && (error?.code === '42703' || error?.code === 'PGRST204');

/**
 * Once per isolate, not once per read. Every admin console poll and every
 * partner context read passes through loadPublishRejections, so before the
 * migration is applied this line would otherwise be the loudest thing in the
 * logs and bury whatever an operator was actually looking for. The warning is
 * about a deploy-time condition that does not change while an isolate lives.
 */
let warnedAboutMissingColumns = false;

const warnMissingColumnsOnce = (message: string) => {
  if (warnedAboutMissingColumns) {
    return;
  }
  warnedAboutMissingColumns = true;
  logEdgeEvent('warn', 'RestaurantApproval publish-rejection columns missing; apply 20261122 migration', {
    error: message,
    note: 'logged once per isolate',
  });
};

/** Tests that assert on the warning start each case from a clean isolate state. */
export const resetPublishRejectionColumnWarning = () => {
  warnedAboutMissingColumns = false;
};

export type PublishReviewState = {
  rejection: PublishRejection | null;
  requestedAt: string | null;
};

/**
 * Where each restaurant stands with FEASTY: sent back with a reason, waiting
 * for a review, or neither. Only restaurants that are NOT published are worth
 * asking about (a live restaurant is in neither state), so callers pass those
 * ids and a fully-live list costs no query at all.
 */
export const loadPublishReviewStates = async (restaurantIds: string[]): Promise<Map<string, PublishReviewState>> => {
  const ids = [...new Set(restaurantIds.filter(Boolean))];
  const states = new Map<string, PublishReviewState>();
  if (ids.length === 0) {
    return states;
  }

  const { data, error } = await serviceClient
    .from('RestaurantApproval')
    .select(PUBLISH_REJECTION_COLUMNS)
    .in('restaurantId', ids);

  if (error) {
    if (isMissingColumnError(error)) {
      warnMissingColumnsOnce(error.message ?? 'column does not exist');
      return states;
    }
    throw new Error(error.message);
  }

  for (const row of (data ?? []) as PublishRejectionRow[]) {
    const rejection = toPublishRejection(row);
    const requestedAt = toPublishRequestedAt(row);
    if (rejection || requestedAt) {
      states.set(row.restaurantId, { rejection, requestedAt });
    }
  }
  return states;
};

/** The rejection half alone, for callers (and tests) that only ask that. */
export const loadPublishRejections = async (restaurantIds: string[]): Promise<Map<string, PublishRejection>> => {
  const rejections = new Map<string, PublishRejection>();
  for (const [restaurantId, state] of await loadPublishReviewStates(restaurantIds)) {
    if (state.rejection) {
      rejections.set(restaurantId, state.rejection);
    }
  }
  return rejections;
};

/**
 * Attaches `publishRejection` and `publishRequestedAt` to restaurant
 * responses: between them they tell the partner app which of the three hidden
 * states a store is in. Published restaurants get nulls without a read.
 */
export const withPublishRejections = async <T extends { id: string; isPublished?: boolean | null }>(
  restaurants: T[]
): Promise<Array<T & { publishRejection: PublishRejection | null; publishRequestedAt: string | null }>> => {
  const states = await loadPublishReviewStates(
    restaurants.filter((restaurant) => restaurant.isPublished !== true).map((restaurant) => restaurant.id)
  );
  return restaurants.map((restaurant) => {
    const state = restaurant.isPublished === true ? null : states.get(restaurant.id) ?? null;
    return {
      ...restaurant,
      publishRejection: state?.rejection ?? null,
      publishRequestedAt: state?.requestedAt ?? null,
    };
  });
};

/**
 * PUBLISHING IS THE APPROVAL.
 *
 * Order placement refuses a restaurant whose approval row says anything other
 * than approved (isRestaurantApprovedForOrders), so a store that is published
 * while its row reads pending is visible, orderable-looking, and 412s every
 * checkout -- for good, since nothing else ever revisits that row. An admin
 * putting a store in front of customers is the decision that row records, so
 * this makes it say so: the row is created if it is missing and lifted to
 * approved if it is not, in the same write that clears anything outstanding
 * (an open rejection and a pending request both go, so a store hidden again
 * later can ask afresh).
 *
 * `approvedByUid` / `approvedAt` are stamped only when the row is not already
 * approved, so re-publishing never overwrites who approved the partner in the
 * first place.
 *
 * Returns whether a rejection was open, for the publish audit entry. It must
 * never block a publish, so before the migration it retries without the
 * publish-review columns rather than failing: the approval still lands.
 */
export const approveAndClearPublishReview = async (
  restaurantId: string,
  adminUid: string,
  at: string
): Promise<boolean> => {
  let approval: PublishRejectionRow | null = null;
  let reviewColumnsMissing = false;

  const read = await serviceClient
    .from('RestaurantApproval')
    .select(PUBLISH_REJECTION_COLUMNS)
    .eq('restaurantId', restaurantId)
    .maybeSingle<PublishRejectionRow>();

  if (read.error) {
    if (!isMissingColumnError(read.error)) {
      throw new Error(read.error.message);
    }
    reviewColumnsMissing = true;
    warnMissingColumnsOnce(read.error.message ?? 'column does not exist');
    // Still needed: whether this store is approved at all is what decides if
    // it can take an order, and that column has always existed.
    const statusOnly = await serviceClient
      .from('RestaurantApproval')
      .select('restaurantId,status')
      .eq('restaurantId', restaurantId)
      .maybeSingle<PublishRejectionRow>();
    if (statusOnly.error) {
      throw new Error(statusOnly.error.message);
    }
    approval = statusOnly.data ?? null;
  } else {
    approval = read.data ?? null;
  }

  const hadRejection = !reviewColumnsMissing && Boolean(toPublishRejection(approval));
  const hadRequest = !reviewColumnsMissing && Boolean(sanitizeText(approval?.publishResubmittedAt));
  const needsApproval = !approval || sanitizeText(approval.status) !== 'approved';

  if (!needsApproval && !hadRejection && !hadRequest) {
    return false;
  }

  const clearedStamps = {
    publishRejectionReason: null,
    publishRejectedAt: null,
    publishRejectedByUid: null,
    publishResubmittedAt: null,
  };
  const approvalFields = needsApproval ? { status: 'approved', approvedByUid: adminUid, approvedAt: at } : {};

  const write = async (withStamps: boolean) =>
    await serviceClient.from('RestaurantApproval').upsert(
      {
        restaurantId,
        ...approvalFields,
        ...(withStamps ? clearedStamps : {}),
        updatedAt: at,
      },
      { onConflict: 'restaurantId' }
    );

  const written = await write(!reviewColumnsMissing);
  if (!written.error) {
    return hadRejection;
  }
  if (!isMissingColumnError(written.error)) {
    throw new Error(written.error.message);
  }

  // PostgREST does not know the review columns (its schema cache can lag the
  // database that the read above just answered from). The approval is the half
  // that cannot wait, so it goes in without them.
  const retried = await write(false);
  if (retried.error) {
    throw new Error(retried.error.message);
  }

  if (reviewColumnsMissing) {
    // The columns really are absent: there is nothing to clear.
    return false;
  }

  // The read saw those columns, so the row may be carrying a rejection reason
  // that this publish has just answered. Dropping the clear left it there to
  // resurface the next time the store was unpublished -- the owner would be
  // shown, as current, a reason FEASTY had already acted on. Still
  // best-effort: a store being live matters more than a stale note, so a
  // second refusal is logged rather than thrown.
  const cleared = await serviceClient
    .from('RestaurantApproval')
    .update({ ...clearedStamps, updatedAt: at })
    .eq('restaurantId', restaurantId);

  if (cleared.error) {
    if (!isMissingColumnError(cleared.error)) {
      throw new Error(cleared.error.message);
    }
    logEdgeEvent('warn', 'published, but the publish-review stamps could not be cleared', {
      error: cleared.error.message ?? 'column not in schema cache',
      note: 'a sent-back reason may resurface if this store is unpublished later',
      restaurantId,
    });
    return false;
  }

  return hadRejection;
};

const truncate = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** The reason split into the lines the admin typed, blanks dropped. */
const reasonParagraphs = (reason: string) =>
  reason
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

const notifyOwnerOfRejection = async (input: { ownerId: string; reason: string; restaurantId: string; restaurantName: string }) => {
  await notifyUsers([input.ownerId], {
    title: 'Your store needs changes before it goes live',
    body: truncate(`${input.reason} ${PUBLISH_REJECTION_NEXT_STEP}`, PUSH_BODY_MAX_LENGTH),
    data: buildNotificationData({
      app: 'partner',
      restaurantId: input.restaurantId,
      routeKey: 'partner_profile',
      status: 'sent_back',
      type: 'restaurant_publish_rejected',
    }),
  });

  // Best-effort, like every transactional email: neither helper throws.
  const recipient = await loadUserEmailRecipient(input.ownerId);
  if (recipient) {
    await sendTransactionalEmail({
      to: recipient.email,
      subject: `${input.restaurantName} needs a few changes before it goes live`,
      html: buildTransactionalEmailHtml({
        heading: 'Your store needs a few changes',
        recipientName: recipient.displayName,
        lines: [
          `We reviewed ${input.restaurantName} and it is not live on FEASTY yet. Here is what needs fixing:`,
          // An admin who writes three fixes on three lines gets three
          // paragraphs: a single line would have run them together, because
          // the email is HTML and the newlines in it collapse.
          ...reasonParagraphs(input.reason),
          PUBLISH_REJECTION_NEXT_STEP,
          'We will review it again as soon as you do.',
        ],
      }),
    });
  }
};

/**
 * Admin: send an approved, unpublished restaurant back to its owner with a
 * reason. The restaurant stays unpublished and leaves the waiting list.
 *
 * Re-rejecting with the SAME reason is a no-op (a double click must not send
 * the owner two pushes); a DIFFERENT reason replaces the old one, is audited
 * and is sent to the owner, because it is new information.
 */
export const adminRejectRestaurantPublish: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const restaurantId = sanitizeText(data.restaurantId);
  if (!restaurantId || restaurantId.length > 128) {
    fail(400, 'A restaurant id is required.');
  }
  const reason = normalizePublishRejectionReason(data.reason);
  if (!reason) {
    fail(400, 'Write what the restaurant needs to fix. The owner sees this reason.');
  }
  if (reason.length > PUBLISH_REJECTION_REASON_MAX_LENGTH) {
    fail(400, `Keep the reason under ${PUBLISH_REJECTION_REASON_MAX_LENGTH} characters.`);
  }

  const { data: restaurant, error: restaurantError } = await serviceClient
    .from('RestaurantRecord')
    .select('id,name,ownerId,isPublished')
    .eq('id', restaurantId)
    .maybeSingle<{ id: string; isPublished: boolean | null; name: string | null; ownerId: string | null }>();
  if (restaurantError) {
    throw new Error(restaurantError.message);
  }
  if (!restaurant) {
    fail(404, 'The selected restaurant could not be found.');
  }
  if (restaurant.isPublished === true) {
    fail(412, 'This restaurant is already live. Unpublish it first if it needs changes.');
  }

  const { data: approval, error: approvalError } = await serviceClient
    .from('RestaurantApproval')
    .select(PUBLISH_REJECTION_COLUMNS)
    .eq('restaurantId', restaurantId)
    .maybeSingle<PublishRejectionRow>();
  if (approvalError) {
    if (isMissingColumnError(approvalError)) {
      fail(503, 'Sending a restaurant back needs a database update that has not been applied yet.');
    }
    throw new Error(approvalError.message);
  }

  // Deliberately NOT gated on the approval row. "Not published" is the whole
  // precondition (the already-live check above is the other half), because the
  // row may legitimately be missing or pending: a partner-created store has no
  // row until an admin publishes it, and telling that owner what to fix is
  // exactly as useful as telling any other. The row is created here if need be,
  // without a status, so this flow never claims anything about approval -- and
  // publishing lifts it to approved either way (approveAndClearPublishReview).
  const previous = toPublishRejection(approval);
  // M1: a no-op (same reason already open) and "nobody to tell" are different
  // outcomes, and the console used to report both as the first one.
  if (previous && previous.reason === reason) {
    return json(200, {
      data: { notified: false, publishRejection: previous, restaurantId, unchanged: true },
    });
  }

  const rejectedAt = nowIso();
  // Upsert, not update: a store with no approval row still has to be able to
  // carry a reason, and the reason is the entire message to the owner. No
  // `status` is written, so an existing row keeps the one it has and a new row
  // takes the table's own default.
  const { error: updateError } = await serviceClient.from('RestaurantApproval').upsert(
    {
      restaurantId,
      publishRejectionReason: reason,
      publishRejectedAt: rejectedAt,
      publishRejectedByUid: context.uid,
      publishResubmittedAt: null,
      updatedAt: rejectedAt,
    },
    { onConflict: 'restaurantId' }
  );
  if (updateError) {
    if (isMissingColumnError(updateError)) {
      fail(503, 'Sending a restaurant back needs a database update that has not been applied yet.');
    }
    throw new Error(updateError.message);
  }

  await createAuditEntry(context.uid, 'restaurant_publish_rejected', 'restaurant', restaurantId, {
    previousReason: previous?.reason ?? null,
    reason,
  });
  await broadcastRestaurantsChanged({ restaurantId });

  const ownerId = sanitizeText(restaurant.ownerId);
  if (ownerId) {
    await notifyOwnerOfRejection({
      ownerId,
      reason,
      restaurantId,
      restaurantName: sanitizeText(restaurant.name, 'Your store'),
    });
  } else {
    logEdgeEvent('warn', 'Restaurant sent back with no owner to notify', { restaurantId });
  }

  return json(200, {
    data: {
      // False here means the restaurant has no owner account to reach, which
      // the console says out loud rather than calling it a no-op.
      notified: Boolean(ownerId),
      publishRejection: { reason, rejectedAt },
      restaurantId,
      unchanged: false,
    },
  });
};

/**
 * Partner (owner only): "please make my store visible" -- after fixing what was
 * sent back, or for the first time. Clears any open rejection, stamps
 * publishResubmittedAt, and the restaurant shows up in the admin console's
 * waiting-to-publish list (where it already appeared: the stamp is what says
 * the owner considers it ready).
 *
 * Valid for ANY hidden store, because a partner cannot publish their own store
 * at all -- gating this on an open rejection left a brand-new partner with no
 * way to ask for a first review.
 *
 * Asking twice is idempotent: the second call returns the first request's
 * timestamp, writes nothing and audits nothing. There is no admin notification
 * to re-send, by design -- the console lists these restaurants either way, and
 * a partner tapping a button is not an event worth waking anybody for.
 */
export const partnerResubmitRestaurantForReview: Handler = async ({ context, data }) => {
  // Owner only: 'restaurant' is also a staff member's role, which the ownerId
  // check below is what actually separates.
  ensureRole(context.role, ['restaurant']);
  const restaurantId = sanitizeText(data.restaurantId);
  if (!restaurantId || restaurantId.length > 128) {
    fail(400, 'A restaurant id is required.');
  }

  const { data: restaurant, error: restaurantError } = await serviceClient
    .from('RestaurantRecord')
    .select('id,ownerId,isPublished')
    .eq('id', restaurantId)
    .maybeSingle<{ id: string; isPublished: boolean | null; ownerId: string | null }>();
  if (restaurantError) {
    throw new Error(restaurantError.message);
  }
  if (!restaurant) {
    fail(404, 'The selected restaurant could not be found.');
  }
  if (sanitizeText(restaurant.ownerId) !== context.uid) {
    fail(403, 'Only the store owner can ask FEASTY to publish it.');
  }
  if (restaurant.isPublished === true) {
    fail(412, ALREADY_PUBLISHED_MESSAGE);
  }

  const { data: approval, error: approvalError } = await serviceClient
    .from('RestaurantApproval')
    .select(PUBLISH_REJECTION_COLUMNS)
    .eq('restaurantId', restaurantId)
    .maybeSingle<PublishRejectionRow>();
  if (approvalError) {
    if (isMissingColumnError(approvalError)) {
      fail(503, MIGRATION_PENDING_MESSAGE);
    }
    throw new Error(approvalError.message);
  }

  const pendingSince = toPublishRequestedAt(approval);
  if (pendingSince) {
    return json(200, { data: { alreadyPending: true, restaurantId, resubmittedAt: pendingSince } });
  }

  const previous = toPublishRejection(approval);
  const resubmittedAt = nowIso();
  const stamp = {
    publishRejectionReason: null,
    publishRejectedAt: null,
    publishRejectedByUid: null,
    publishResubmittedAt: resubmittedAt,
    updatedAt: resubmittedAt,
  };

  // THE ASK WRITES NO `status`, EVER. It used to insert a row with status
  // 'pending' for a partner-created store, and order placement refuses any row
  // that is not approved -- so a store that asked and was then published 412'd
  // every checkout, permanently, because of a button the owner pressed.
  //
  // The row itself is fine to create, and has to be: the stamp is what shows
  // "Waiting for FEASTY to review" after a reload, and the owner this button
  // exists for -- a brand-new partner whose store FEASTY has never published --
  // is exactly the one with no row to stamp. So this upserts, like reject does,
  // and leaves `status` entirely alone: an existing row keeps the one it has, a
  // new row takes the table's own default, and publishing lifts it to approved
  // either way (approveAndClearPublishReview).
  const { error: stampError } = await serviceClient
    .from('RestaurantApproval')
    .upsert({ restaurantId, ...stamp }, { onConflict: 'restaurantId' });
  if (stampError) {
    if (isMissingColumnError(stampError)) {
      fail(503, MIGRATION_PENDING_MESSAGE);
    }
    throw new Error(stampError.message);
  }

  await createAuditEntry(context.uid, 'restaurant_publish_requested', 'restaurant', restaurantId, {
    previousReason: previous?.reason ?? null,
    resubmittedAt,
  });
  await broadcastRestaurantsChanged({ restaurantId });

  return json(200, { data: { alreadyPending: false, restaurantId, resubmittedAt } });
};
