/**
 * "Sent back to the restaurant": an admin declined to publish an approved
 * restaurant, with a reason the owner can act on. The owner fixes it in the
 * partner app and taps Ask FEASTY to publish, which clears the rejection and
 * puts the restaurant back in the admin's waiting-to-publish list.
 *
 * Shared by the edge functions (which store it on RestaurantApproval, see
 * supabase/migrations/20261122_restaurant_publish_rejection.sql), the partner
 * app (the banner) and admin-web (the separate "Sent back" list), so all three
 * agree on what counts as an OPEN rejection.
 */

/** Long enough for a short list of fixes; short enough to fit a push body. */
export const PUBLISH_REJECTION_REASON_MAX_LENGTH = 500;

/**
 * What the owner is told to do, in the push, the email and the banner.
 *
 * It names the button exactly as the app draws it. The first wording named a
 * control that no longer exists, so an owner reading it had to guess which tap
 * was meant.
 */
export const PUBLISH_REJECTION_NEXT_STEP =
  'Fix this in the FEASTY Partner app, then tap Ask FEASTY to publish.';

export type PublishRejection = {
  reason: string;
  rejectedAt: string;
};

/**
 * The trimmed reason, or null when there is none to store. Internal runs of
 * whitespace are kept: an admin may write the fixes as separate lines.
 */
export const normalizePublishRejectionReason = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

/**
 * The open rejection held by a RestaurantApproval row, or null. A rejection is
 * open only while BOTH the reason and the time are set; asking FEASTY to
 * publish and publishing both clear them.
 */
export const toPublishRejection = (
  row:
    | {
        publishRejectionReason?: string | null;
        publishRejectedAt?: string | null;
      }
    | null
    | undefined
): PublishRejection | null => {
  const reason = normalizePublishRejectionReason(row?.publishRejectionReason);
  const rejectedAt = typeof row?.publishRejectedAt === 'string' ? row.publishRejectedAt.trim() : '';
  return reason && rejectedAt ? { reason, rejectedAt } : null;
};

/**
 * True when the restaurant is waiting on its OWNER rather than on an admin:
 * unpublished, with an open rejection. A live restaurant is never "sent back",
 * whatever an old rejection says.
 */
export const isSentBackToRestaurant = (restaurant: {
  isPublished?: boolean | null;
  publishRejection?: PublishRejection | null;
}): boolean => restaurant.isPublished !== true && Boolean(restaurant.publishRejection?.reason);

type PublishReviewState = {
  isPublished?: boolean | null;
  publishRejection?: PublishRejection | null;
  /** When the owner last asked FEASTY to publish; cleared when it is published. */
  publishRequestedAt?: string | null;
};

/**
 * True when the ball is in FEASTY's court: not visible, nothing sent back, and
 * the owner has asked for a review. This is the state the partner app reports
 * as "Waiting for FEASTY to review" and the state that makes a second ask a
 * no-op rather than another nudge.
 *
 * A new rejection outranks an old request, which is why the rejection is
 * checked first: being sent back means the owner has something to do again.
 */
export const isAwaitingPublishReview = (restaurant: PublishReviewState): boolean =>
  restaurant.isPublished !== true &&
  !isSentBackToRestaurant(restaurant) &&
  Boolean(typeof restaurant.publishRequestedAt === 'string' && restaurant.publishRequestedAt.trim());

/**
 * True when the owner has never asked (or was answered and is hidden again):
 * not visible, nothing sent back, no request outstanding. The one state whose
 * action is "Ask FEASTY to publish".
 */
export const canRequestPublishReview = (restaurant: PublishReviewState): boolean =>
  restaurant.isPublished !== true && !isSentBackToRestaurant(restaurant) && !isAwaitingPublishReview(restaurant);
