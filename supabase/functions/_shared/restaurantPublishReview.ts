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
 * Publishing answers everything outstanding: an open rejection and a pending
 * request both go, so that unpublishing the store later leaves the owner able
 * to ask again rather than looking like they already have. Returns whether a
 * rejection was open, for the publish audit entry.
 *
 * Reads before writing so the return value is honest and so an approval row
 * with nothing on it costs no write. Never blocks a publish: before the
 * migration there is nothing to clear.
 */
export const clearPublishRejectionOnPublish = async (restaurantId: string, at: string): Promise<boolean> => {
  const { data: approval, error: readError } = await serviceClient
    .from('RestaurantApproval')
    .select(PUBLISH_REJECTION_COLUMNS)
    .eq('restaurantId', restaurantId)
    .maybeSingle<PublishRejectionRow>();

  if (readError) {
    if (isMissingColumnError(readError)) {
      return false;
    }
    throw new Error(readError.message);
  }

  const hadRejection = Boolean(toPublishRejection(approval));
  const hadRequest = Boolean(sanitizeText(approval?.publishResubmittedAt));
  if (!approval || (!hadRejection && !hadRequest)) {
    return false;
  }

  const { error: clearError } = await serviceClient
    .from('RestaurantApproval')
    .update({
      publishRejectionReason: null,
      publishRejectedAt: null,
      publishRejectedByUid: null,
      publishResubmittedAt: null,
      updatedAt: at,
    })
    .eq('restaurantId', restaurantId);

  if (clearError) {
    if (isMissingColumnError(clearError)) {
      return false;
    }
    throw new Error(clearError.message);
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
  if (!approval) {
    fail(412, 'This restaurant has no approval record, so it cannot be sent back.');
  }

  // Sending back means "approved, but not ready for customers yet". A
  // restaurant whose approval is still pending has not been approved at all,
  // and one marked unpublished was taken down rather than reviewed; neither is
  // a state this flow can speak about, and the owner would be told to fix
  // something that is not what is holding them up.
  const approvalStatus = sanitizeText(approval.status);
  if (approvalStatus !== 'approved') {
    fail(
      412,
      `This restaurant is ${approvalStatus || 'not approved'}, not approved and waiting to be published, so it cannot be sent back.`
    );
  }

  const previous = toPublishRejection(approval);
  // M1: a no-op (same reason already open) and "nobody to tell" are different
  // outcomes, and the console used to report both as the first one.
  if (previous && previous.reason === reason) {
    return json(200, {
      data: { notified: false, publishRejection: previous, restaurantId, unchanged: true },
    });
  }

  const rejectedAt = nowIso();
  const { data: updated, error: updateError } = await serviceClient
    .from('RestaurantApproval')
    .update({
      publishRejectionReason: reason,
      publishRejectedAt: rejectedAt,
      publishRejectedByUid: context.uid,
      updatedAt: rejectedAt,
    })
    .eq('restaurantId', restaurantId)
    .select('restaurantId')
    .maybeSingle<{ restaurantId: string }>();
  if (updateError) {
    throw new Error(updateError.message);
  }
  if (!updated) {
    fail(404, 'The selected restaurant could not be found.');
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

  if (approval) {
    const { error: updateError } = await serviceClient
      .from('RestaurantApproval')
      .update(stamp)
      .eq('restaurantId', restaurantId);
    if (updateError) {
      if (isMissingColumnError(updateError)) {
        fail(503, MIGRATION_PENDING_MESSAGE);
      }
      throw new Error(updateError.message);
    }
  } else {
    // A store the partner created themselves has no approval row yet. 'pending'
    // is the truthful status for one FEASTY has not published, and it grants
    // nothing: order placement requires 'approved', and an unpublished store
    // takes no orders anyway.
    const { error: insertError } = await serviceClient
      .from('RestaurantApproval')
      .insert({ restaurantId, status: 'pending', createdAt: resubmittedAt, ...stamp });
    if (insertError) {
      if (isMissingColumnError(insertError)) {
        fail(503, MIGRATION_PENDING_MESSAGE);
      }
      throw new Error(insertError.message);
    }
  }

  await createAuditEntry(context.uid, 'restaurant_publish_requested', 'restaurant', restaurantId, {
    previousReason: previous?.reason ?? null,
    resubmittedAt,
  });
  await broadcastRestaurantsChanged({ restaurantId });

  return json(200, { data: { alreadyPending: false, restaurantId, resubmittedAt } });
};
