import {
  ADMIN_RESTAURANT_LOCATION_REQUIRED_MESSAGE,
  ADMIN_RESTAURANT_OUTSIDE_NIGERIA_MESSAGE,
  restaurantLocationBlock,
} from '../../../../packages/domain/src/restaurantLocation.ts';
import {
  isSentBackToRestaurant,
  normalizePublishRejectionReason,
  PUBLISH_REJECTION_REASON_MAX_LENGTH,
  type PublishRejection,
} from '../../../../packages/domain/src/publishRejection.ts';

/**
 * Why Publish cannot succeed for this restaurant, or undefined when it can.
 *
 * Runs the same rule the server applies (`adminSetRestaurantPublished` calls
 * the shared restaurantLocationBlock), so the button is disabled exactly when
 * the server would answer 412. Before this, Publish on a restaurant with no pin
 * returned a refusal that rendered at the top of the page while the button sat
 * far below, so the click looked like it did nothing.
 */
export const publishBlockedReason = (restaurant: {
  isPublished?: boolean | null;
  latitude?: unknown;
  longitude?: unknown;
}): string | undefined => {
  const block = restaurantLocationBlock(restaurant, {
    isPublished: true,
    latitude: restaurant.latitude,
    longitude: restaurant.longitude,
  });

  if (block === 'missing') {
    return ADMIN_RESTAURANT_LOCATION_REQUIRED_MESSAGE;
  }

  if (block === 'outside-nigeria') {
    return ADMIN_RESTAURANT_OUTSIDE_NIGERIA_MESSAGE;
  }

  return undefined;
};

export const PARTNER_PAYOUT_MISSING_REASON =
  'No payout details on file. The partner must resubmit onboarding with a bank account before they can be approved.';

/**
 * Why partner Approve cannot succeed, or undefined when it can. The server
 * (resolvePayoutActivationPlan in _shared/partnerPayoutActivation.ts) refuses
 * an approval with 412 when the application has no payout row, and the review
 * block's `payout` is that row.
 */
export const partnerApproveBlockedReason = (application: {
  onboarding?: { payout?: unknown } | null;
}): string | undefined => (application.onboarding?.payout ? undefined : PARTNER_PAYOUT_MISSING_REASON);

/**
 * The publishing card's three groups. A restaurant sent back to its owner is
 * waiting on THEM, not on an admin, so it leaves the waiting-to-publish list
 * (and its count) for a separate "Sent back to restaurant" list rather than
 * disappearing. Order within each group is kept.
 */
export const splitPublishingRestaurants = <
  T extends { isPublished?: boolean | null; publishRejection?: PublishRejection | null },
>(
  restaurants: readonly T[]
): { sentBack: T[]; waitingOrLive: T[] } => {
  const sentBack: T[] = [];
  const waitingOrLive: T[] = [];
  for (const restaurant of restaurants) {
    (isSentBackToRestaurant(restaurant) ? sentBack : waitingOrLive).push(restaurant);
  }
  return { sentBack, waitingOrLive };
};

export type SendBackReasonInput =
  | { kind: 'cancelled' }
  | { kind: 'invalid'; message: string }
  | { kind: 'ok'; reason: string };

/**
 * Reads the answer to the "what must they fix?" prompt. `null` is Cancel/Esc
 * and does nothing. Unlike the application Reject, a reason is REQUIRED: it
 * is the whole message the owner receives, and "sent back" with no reason
 * gives them nothing to fix.
 */
export const readSendBackReason = (raw: string | null): SendBackReasonInput => {
  if (raw === null) {
    return { kind: 'cancelled' };
  }
  const reason = normalizePublishRejectionReason(raw);
  if (!reason) {
    return { kind: 'invalid', message: 'Nothing was sent: write what the restaurant needs to fix.' };
  }
  if (reason.length > PUBLISH_REJECTION_REASON_MAX_LENGTH) {
    return {
      kind: 'invalid',
      message: `Nothing was sent: keep the reason under ${PUBLISH_REJECTION_REASON_MAX_LENGTH} characters.`,
    };
  }
  return { kind: 'ok', reason };
};
