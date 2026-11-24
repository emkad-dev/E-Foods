import { callAdminRpc } from '../lib/rpc';

type SetRestaurantPublishedInput = {
  restaurantId: string;
  isPublished: boolean;
};

type SetRestaurantPublishedResult = {
  id: string;
  isPublished: boolean;
  name: string;
};

export const setRestaurantPublished = (input: SetRestaurantPublishedInput) =>
  callAdminRpc<SetRestaurantPublishedResult>('adminSetRestaurantPublished', input, { write: true });

type RejectRestaurantPublishResult = {
  /**
   * False when there is no owner account to reach -- NOT "nothing happened".
   * `unchanged` is the no-op; the two were one flag and the console reported a
   * restaurant with no owner as a duplicate send.
   */
  notified: boolean;
  publishRejection: { reason: string; rejectedAt: string };
  restaurantId: string;
  /** The same reason was already open, so nothing was written or sent. */
  unchanged: boolean;
};

/** Sends an unpublished restaurant back to its owner; the owner gets the reason by push and email. */
export const rejectRestaurantPublish = (input: { restaurantId: string; reason: string }) =>
  callAdminRpc<RejectRestaurantPublishResult>('adminRejectRestaurantPublish', input, { write: true });

type ReviewDispatchApplicationResult = {
  applicationId: string;
  approvedByUid: string | null;
  decision: 'approve' | 'reject';
  role: 'dispatch' | 'customer';
  tokenRefreshRequired: boolean;
};

type ReviewPartnerApplicationResult = {
  applicationId: string;
  approvedByUid: string | null;
  decision: 'approve' | 'reject';
  restaurantId: string | null;
  role: 'restaurant' | 'customer';
  tokenRefreshRequired: boolean;
};

export const reviewDispatchApplication = (input: {
  applicationId: string;
  decision: 'approve' | 'reject';
  rejectionReason?: string;
}) => callAdminRpc<ReviewDispatchApplicationResult>('adminReviewDispatchApplication', input, { write: true });

export const reviewPartnerApplication = (input: {
  applicationId: string;
  decision: 'approve' | 'reject';
  rejectionReason?: string;
}) => callAdminRpc<ReviewPartnerApplicationResult>('adminReviewPartnerApplication', input, { write: true });
