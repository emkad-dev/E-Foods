// Admin domain: the approval queue and application reviews, platform
// dashboards, the support agent inbox, broadcasts, promos, and the one-shot
// first-admin bootstrap.

import {
  USER_ACCOUNT_COLUMNS,
  buildUserAccountResponse,
  loadUserRoles,
  syncUserRoleState,
  updateUserAccount,
  type UserAccountRow,
} from '../accounts.ts';
import {
  DISPATCH_APPLICATION_COLUMNS,
  DISPATCH_APPLICATION_STATUS,
  PARTNER_APPLICATION_COLUMNS,
  PARTNER_APPLICATION_STATUS,
  buildDispatchApplicationResponse,
  buildPartnerApplicationResponse,
  loadDispatchApplication,
  loadPartnerApplication,
  type DispatchApplicationRow,
  type PartnerApplicationRow,
} from '../applications.ts';
import { loadPartnerOnboardingReviews } from '../partnerOnboardingReview.ts';
import {
  buildRestaurantPayoutRow,
  buildRiderRosterRow,
  findPayoutProfile,
  summarizeSettlement,
  type PaidTransactionInput,
  type PayoutProfileInput,
  type PayoutRestaurantInput,
  type RiderRosterInput,
} from '../adminFleetReads.ts';
import { createAuditEntry } from '../auditLog.ts';
import { adminForceCancelOrder, adminForceCompleteOrder, adminResolveOrderReport } from '../adminOrderInterventions.ts';
import { adminSendOrderRefund } from '../adminOrderRefund.ts';
import {
  restaurantOwedForOrder,
  selectAttentionOrders,
  summarizePendingPayouts,
  type RestaurantOwedEntry,
} from '../../../../packages/domain/src/adminOrders.ts';
import { adminGetRiderPayouts } from '../riderPayoutAccount.ts';
import { adminSetRestaurantDeliveryProvider } from '../restaurantDeliveryProviderAdmin.ts';
import { loadPlatformDispatchEnabled, loadRestaurantDeliveryProviders } from '../deliveryProvider.ts';
import { resolveBroadcastAudience, type BroadcastSegment } from '../broadcast.ts';
import { serviceClient } from '../client.ts';
import { PROMO_CODE_COLUMNS, normalizePromoCode, type PromoCodeRow } from '../promoCodes.ts';
import {
  DEFAULT_DISPATCH_STATUS,
  DEFAULT_DISPATCH_VEHICLE,
  DISPATCH_RIDER_COLUMNS,
  buildDispatchRiderResponse,
  ensureDispatchRiderRecord,
  type DispatchRiderRow,
} from '../dispatchRiders.ts';
import { upsertCourierShiftSlots } from '../courierSupply.ts';
import { buildTransactionalEmailHtml, loadUserEmailRecipient, sendTransactionalEmail } from '../email.ts';
import { DEFAULT_NIGERIA_COORDINATE } from '../nigeriaGeography.ts';
import {
  buildNotificationData,
  notifyUsers,
  sendPushNotificationsToUsers,
} from '../notifications.ts';
import {
  CUSTOMER_ORDER_COLUMNS,
  FAILED_ORDER_STATUSES,
  isOrderCleanForReporting,
  loadOrderRelations,
  maybeExpireUnpaidOrder,
  normalizeOrderStatus,
  toOrderSnapshotResponse,
  type CustomerOrderRow,
} from '../orders.ts';
import {
  buildInProgressDeliveries,
  chunk,
  IN_PROGRESS_ASSIGNMENT_CHUNK,
  IN_PROGRESS_ORDER_LIMIT,
  RIDER_HELD_ORDER_STATUSES,
  type InProgressAssignmentInput,
  type InProgressOrderInput,
} from '../dispatchInProgress.ts';
import { resolvePayoutActivationPlan } from '../partnerPayoutActivation.ts';
import { createPaystackSubaccount, resolvePaystackBankAccount } from '../paystack.ts';
import { loadRiskEvents, type RiskEventRow } from '../riskEvents.ts';
import {
  broadcastPromosChanged,
  broadcastRestaurantsChanged,
  broadcastSupportInboxChanged,
  broadcastSupportThreadChanged,
} from '../realtime.ts';
import { listFeatureFlags, loadFeatureFlagMap, upsertFeatureFlag } from '../featureFlags.ts';
import { loadOperationalAlerts, resolveOperationalAlert } from '../operationalAlerts.ts';
import {
  DEFAULT_DELIVERY_TIME,
  RESTAURANT_APPROVAL_COLUMNS,
  RESTAURANT_COLUMNS,
  buildRestaurantResponse,
  type RestaurantApprovalRow,
  type RestaurantRecordRow,
} from '../restaurants.ts';
import { ADMIN_ACTIONS } from '../rpc/actions.ts';
import { buildNameKey, nowIso, parseInteger, parseNumber, roundCurrency, sanitizeOptionalText, sanitizeText } from '../rpc/coercion.ts';
import {
  ensureRole,
  getBootstrapRequestContext,
  type AuthenticatedRequestContext,
} from '../rpc/context.ts';
import { defineRpcDomain, type AnonymousRpcHandler, type RpcHandler } from '../rpc/registry.ts';
import { fail, json } from '../rpc/respond.ts';
import { assertRestaurantLocationAllowsPublish } from '../restaurantLocation.ts';
import {
  adminRejectRestaurantPublish,
  approveAndClearPublishReview,
  withPublishRejections,
} from '../restaurantPublishReview.ts';
import {
  ADMIN_RESTAURANT_LOCATION_REQUIRED_MESSAGE,
  ADMIN_RESTAURANT_OUTSIDE_NIGERIA_MESSAGE,
} from '../../../../packages/domain/src/restaurantLocation.ts';
import { appendSupportMessage, isSupportStatus, type SupportConversationRow, type SupportMessageRow } from '../support.ts';

type Handler = RpcHandler<AuthenticatedRequestContext>;

type BroadcastRow = {
  id: string;
  title: string;
  category: string;
  channels: string[];
  segment: BroadcastSegment;
  emailSubject: string | null;
  emailBody: string | null;
  pushTitle: string | null;
  pushBody: string | null;
  status: string;
  scheduledAt: string | null;
  recipientCount: number;
  sentEmail: number;
  failedEmail: number;
  sentPush: number;
  failedPush: number;
  createdByUid: string;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
};

type PromoRow = {
  id: string;
  title: string;
  body: string;
  actionUrl: string | null;
  active: boolean;
  startsAt: string | null;
  endsAt: string | null;
  createdByUid: string;
  createdAt: string;
  updatedAt: string;
};

const getBootstrapAdminEmails = () =>
  (Deno.env.get('BOOTSTRAP_ADMIN_EMAILS') ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

const validatePromoComposition = (input: {
  actionUrl: unknown;
  startsAt: unknown;
  endsAt: unknown;
  imageUrl: unknown;
  detailBody: unknown;
  terms: unknown;
  ctaLabel: unknown;
}) => {
  const actionUrlRaw = sanitizeText(input.actionUrl);
  // Only in-app deep links are allowed — an absolute/external URL in a banner
  // that every user sees is an open-redirect footgun.
  if (actionUrlRaw && !actionUrlRaw.startsWith('/')) {
    fail(400, 'actionUrl must be an in-app path starting with "/".');
  }
  const actionUrl = actionUrlRaw || null;

  const parseWindow = (value: unknown, label: string): string | null => {
    const raw = sanitizeText(value);
    if (!raw) {
      return null;
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      fail(400, `A valid ${label} timestamp is required.`);
    }
    return parsed.toISOString();
  };

  const startsAt = parseWindow(input.startsAt, 'startsAt');
  const endsAt = parseWindow(input.endsAt, 'endsAt');
  if (startsAt && endsAt && new Date(endsAt).getTime() < new Date(startsAt).getTime()) {
    fail(400, 'endsAt must be after startsAt.');
  }
  const imageUrlRaw = sanitizeText(input.imageUrl);
  // Hero image, if present, must be a Supabase Storage public URL on this
  // project's storage host (same host we upload to) — never an arbitrary
  // external URL, or another project's storage host, shown to every customer.
  const storagePrefix = `${(Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '')}/storage/v1/object/public/promo-assets/`;
  if (imageUrlRaw && !imageUrlRaw.startsWith(storagePrefix)) {
    fail(400, 'imageUrl must be an uploaded promo asset.');
  }
  const imageUrl = imageUrlRaw || null;
  const detailBody = sanitizeText(input.detailBody) || null;
  const terms = sanitizeText(input.terms) || null;
  const ctaLabel = sanitizeText(input.ctaLabel) || null;

  return { actionUrl, startsAt, endsAt, imageUrl, detailBody, terms, ctaLabel };
};

const BROADCAST_CATEGORIES = ['marketing', 'transactional'] as const;
const isBroadcastCategory = (value: unknown): value is (typeof BROADCAST_CATEGORIES)[number] =>
  typeof value === 'string' && (BROADCAST_CATEGORIES as readonly string[]).includes(value);

const validateBroadcastComposition = (input: {
  category: unknown;
  channels: unknown;
  segment: unknown;
  emailSubject: unknown;
  emailBody: unknown;
  pushTitle: unknown;
  pushBody: unknown;
}) => {
  if (!isBroadcastCategory(input.category)) {
    fail(400, 'A valid category is required.');
  }
  const channels = Array.isArray(input.channels)
    ? input.channels.filter((channel) => channel === 'email' || channel === 'push')
    : [];
  if (channels.length === 0) {
    fail(400, 'At least one channel (email or push) is required.');
  }
  if (channels.includes('email') && (!sanitizeText(input.emailSubject) || !sanitizeText(input.emailBody))) {
    fail(400, 'Email subject and body are required for the email channel.');
  }
  if (channels.includes('push') && (!sanitizeText(input.pushTitle) || !sanitizeText(input.pushBody))) {
    fail(400, 'Push title and body are required for the push channel.');
  }
  const segment = (input.segment && typeof input.segment === 'object' ? input.segment : {}) as BroadcastSegment;
  if (
    input.category === 'marketing' &&
    !(segment.roles ?? []).includes('customer') &&
    !segment.activity &&
    !segment.restaurantId
  ) {
    fail(400, 'Marketing broadcasts must target customers.');
  }
  return { channels, segment };
};

/**
 * One-shot escalation for a brand new deployment: only an allow-listed email
 * may run it, and only while no admin exists at all.
 */
const bootstrapFirstAdmin: AnonymousRpcHandler = async ({ request }) => {
  const context = await getBootstrapRequestContext(request);
  const allowedEmails = getBootstrapAdminEmails();
  if (!allowedEmails.includes(context.email.toLowerCase())) {
    fail(403, 'This account is not allowed to run the first-admin bootstrap flow.');
  }

  const { count, error } = await serviceClient
    .from('UserRole')
    .select('userId', { count: 'exact', head: true })
    .eq('role', 'admin');

  if (error) {
    throw new Error(error.message);
  }

  if ((count ?? 0) > 0) {
    fail(412, 'An admin account already exists. Use the admin access tools for further role changes.');
  }

  await syncUserRoleState(context.uid, 'admin', context.uid, {
    accountDisabled: false,
    disabledAt: null,
    disabledByUid: null,
    lastPrivilegedRole: 'admin',
  });
  await createAuditEntry(context.uid, 'first_admin_bootstrapped', 'user_role', context.uid, {
    email: context.email.toLowerCase(),
  });
  await notifyUsers([context.uid], {
    title: 'Admin access enabled',
    body: 'This account is now the first platform admin.',
    data: buildNotificationData({
      app: 'admin',
      routeKey: 'admin_access',
      type: 'staff_access',
    }),
  });

  return json(200, {
    data: {
      role: 'admin',
      targetUid: context.uid,
      tokenRefreshRequired: true,
    },
  });
};

const adminGetApprovalQueue: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);

  const [
    { data: restaurants, error: restaurantError },
    { data: approvals, error: approvalError },
    { data: dispatchApplications, error: dispatchError },
    { data: partnerApplications, error: partnerError },
  ] = await Promise.all([
    serviceClient
      .from('RestaurantRecord')
      .select(RESTAURANT_COLUMNS)
      .order('isPublished', { ascending: true })
      .order('updatedAt', { ascending: false }),
    serviceClient
      .from('RestaurantApproval')
      .select(RESTAURANT_APPROVAL_COLUMNS),
    serviceClient
      .from('DispatchApplicationRecord')
      .select(DISPATCH_APPLICATION_COLUMNS)
      .eq('status', DISPATCH_APPLICATION_STATUS.PENDING)
      .order('submittedAt', { ascending: false }),
    serviceClient
      .from('PartnerApplicationRecord')
      .select(PARTNER_APPLICATION_COLUMNS)
      .eq('status', PARTNER_APPLICATION_STATUS.PENDING)
      .order('submittedAt', { ascending: false }),
  ]);

  if (restaurantError) {
    throw new Error(restaurantError.message);
  }
  if (approvalError) {
    throw new Error(approvalError.message);
  }
  if (dispatchError) {
    throw new Error(dispatchError.message);
  }
  if (partnerError) {
    throw new Error(partnerError.message);
  }

  const approvalByRestaurantId = new Map(
    ((approvals ?? []) as RestaurantApprovalRow[]).map((approval) => [approval.restaurantId, approval])
  );

  const pendingPartnerApplications = (partnerApplications ?? []) as PartnerApplicationRow[];
  const onboardingByUid = await loadPartnerOnboardingReviews(
    pendingPartnerApplications.map((application) => sanitizeText(application.uid))
  );

  return json(200, {
    data: {
      dispatchApplications: ((dispatchApplications ?? []) as DispatchApplicationRow[]).map(
        buildDispatchApplicationResponse
      ),
      partnerApplications: pendingPartnerApplications.map((application) => ({
        ...buildPartnerApplicationResponse(application),
        onboarding: onboardingByUid.get(sanitizeText(application.uid)) ?? null,
      })),
      // `publishRejection` is what splits an unpublished restaurant between the
      // console's waiting-to-publish list and its "Sent back to restaurant" list.
      restaurants: await withPublishRejections(
        ((restaurants ?? []) as RestaurantRecordRow[]).map((restaurant) =>
          buildRestaurantResponse(restaurant, approvalByRestaurantId.get(restaurant.id) ?? null)
        )
      ),
    },
  });
};

const adminReviewDispatchApplication: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const applicationId = sanitizeText(data.applicationId);
  const decision = sanitizeText(data.decision);
  const rejectionReason = sanitizeOptionalText(data.rejectionReason);

  if (!applicationId) {
    fail(400, 'A dispatch application id is required.');
  }
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Use approve or reject when reviewing a dispatch application.');
  }

  const application = await loadDispatchApplication(applicationId);
  if (!application) {
    fail(404, 'The selected dispatch application could not be found.');
  }

  // Re-deciding the same way is idempotent, so a double-click in the console
  // does not 412 the operator.
  const currentStatus = sanitizeText(application.status, DISPATCH_APPLICATION_STATUS.PENDING);
  if (decision === 'approve' && currentStatus === DISPATCH_APPLICATION_STATUS.APPROVED) {
    return json(200, {
      data: {
        approvedByUid: sanitizeOptionalText(application.approvedByUid),
        applicationId,
        decision,
        role: 'dispatch',
        tokenRefreshRequired: true,
      },
    });
  }
  if (decision === 'reject' && currentStatus === DISPATCH_APPLICATION_STATUS.REJECTED) {
    return json(200, {
      data: {
        approvedByUid: sanitizeOptionalText(application.approvedByUid),
        applicationId,
        decision,
        role: 'customer',
        tokenRefreshRequired: false,
      },
    });
  }
  if (currentStatus !== DISPATCH_APPLICATION_STATUS.PENDING) {
    fail(412, `This dispatch application has already been reviewed as ${currentStatus}.`);
  }

  const reviewedAt = nowIso();
  if (decision === 'approve') {
    await syncUserRoleState(applicationId, 'dispatch', context.uid, {
      accountDisabled: false,
      disabledAt: null,
      disabledByUid: null,
      lastPrivilegedRole: 'dispatch',
    });
    await updateUserAccount(applicationId, {
      dispatchApplicationStatus: DISPATCH_APPLICATION_STATUS.APPROVED,
      dispatchApplicationReviewedAt: reviewedAt,
      dispatchApplicationRejectionReason: null,
      displayName: sanitizeText(application.displayName, application.email.split('@')[0]),
      phoneNumber: sanitizeText(application.phoneNumber),
      updatedAt: reviewedAt,
    });
    const vehicleMake = sanitizeOptionalText(application.vehicleMake);
    const vehicleModel = sanitizeOptionalText(application.vehicleModel);
    const vehiclePlateNumber = sanitizeOptionalText(application.vehiclePlateNumber);
    const licenseNumber = sanitizeOptionalText(application.licenseNumber);
    await ensureDispatchRiderRecord(applicationId, {
      acceptanceRate: 100,
      completedTrips: 0,
      currentAddress: application.currentAddress,
      displayName: sanitizeText(application.displayName, 'Dispatch rider'),
      lga: application.lga,
      latitude: parseNumber(application.latitude, DEFAULT_NIGERIA_COORDINATE.latitude),
      longitude: parseNumber(application.longitude, DEFAULT_NIGERIA_COORDINATE.longitude),
      licenseNumber,
      phoneNumber: application.phoneNumber,
      region: application.region,
      verifiedAt: reviewedAt,
      verifiedByUid: context.uid,
      verificationStatus: 'approved',
      vehicleMake,
      vehicleModel,
      vehiclePlateNumber,
      status: DEFAULT_DISPATCH_STATUS,
      vehicleType: sanitizeText(application.vehicleType, DEFAULT_DISPATCH_VEHICLE),
      zone: sanitizeText(application.region),
    });
    const seedShiftSlots = [8, 12, 16].map((hour, index) => {
      const slotStart = new Date(reviewedAt);
      slotStart.setUTCHours(hour, 0, 0, 0);
      if (slotStart.getTime() < Date.parse(reviewedAt)) {
        slotStart.setUTCDate(slotStart.getUTCDate() + 1);
      }

      const slotEnd = new Date(slotStart);
      slotEnd.setUTCHours(hour + 4, 0, 0, 0);

      return {
        endsAt: slotEnd.toISOString(),
        forecastDemand: [2, 3, 4][index] ?? 2,
        notes:
          index === 0 ? 'Morning rider coverage' : index === 1 ? 'Lunch demand window' : 'Evening demand window',
        startsAt: slotStart.toISOString(),
        status: 'planned',
      };
    });
    await upsertCourierShiftSlots(applicationId, seedShiftSlots);

    const { error: applicationError } = await serviceClient
      .from('DispatchApplicationRecord')
      .update({
        approvedByUid: context.uid,
        rejectionReason: null,
        reviewedAt,
        verifiedAt: reviewedAt,
        verifiedByUid: context.uid,
        verificationStatus: 'approved',
        status: DISPATCH_APPLICATION_STATUS.APPROVED,
        reviewNotes: null,
        updatedAt: reviewedAt,
      })
      .eq('id', applicationId);

    if (applicationError) {
      throw new Error(applicationError.message);
    }
  } else {
    const { error: applicationError } = await serviceClient
      .from('DispatchApplicationRecord')
      .update({
        approvedByUid: context.uid,
        rejectionReason: rejectionReason ?? 'Application rejected by admin review.',
        reviewedAt,
        verifiedAt: reviewedAt,
        verifiedByUid: context.uid,
        verificationStatus: 'rejected',
        reviewNotes: rejectionReason ?? 'Application rejected by admin review.',
        status: DISPATCH_APPLICATION_STATUS.REJECTED,
        updatedAt: reviewedAt,
      })
      .eq('id', applicationId);

    if (applicationError) {
      throw new Error(applicationError.message);
    }

    await updateUserAccount(applicationId, {
      dispatchApplicationStatus: DISPATCH_APPLICATION_STATUS.REJECTED,
      dispatchApplicationReviewedAt: reviewedAt,
      dispatchApplicationRejectionReason: rejectionReason ?? 'Application rejected by admin review.',
      updatedAt: reviewedAt,
    });
  }

  await createAuditEntry(
    context.uid,
    decision === 'approve' ? 'dispatch_application_approved' : 'dispatch_application_rejected',
    'dispatch_application',
    applicationId,
    {
      rejectionReason: rejectionReason ?? null,
      vehicleType: sanitizeText(application.vehicleType),
      verificationStatus: decision === 'approve' ? 'approved' : 'rejected',
    }
  );
  await notifyUsers([applicationId], {
    title:
      decision === 'approve' ? 'Dispatch application approved' : 'Dispatch application update',
    body:
      decision === 'approve'
        ? 'Your dispatch application was approved. Sign in to access the dispatch workspace.'
        : rejectionReason ?? 'Your dispatch application was rejected by admin review.',
    data: buildNotificationData({
      app: 'dispatch',
      routeKey: decision === 'approve' ? 'dispatch_profile' : 'dispatch_login',
      status: decision === 'approve' ? DISPATCH_APPLICATION_STATUS.APPROVED : DISPATCH_APPLICATION_STATUS.REJECTED,
      type: 'application_reviewed',
    }),
  });

  return json(200, {
    data: {
      approvedByUid: decision === 'approve' ? context.uid : null,
      applicationId,
      decision,
      role: decision === 'approve' ? 'dispatch' : 'customer',
      tokenRefreshRequired: decision === 'approve',
    },
  });
};

const adminReviewPartnerApplication: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const applicationId = sanitizeText(data.applicationId);
  const decision = sanitizeText(data.decision);
  const rejectionReason = sanitizeOptionalText(data.rejectionReason);

  if (!applicationId) {
    fail(400, 'A partner application id is required.');
  }
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Use approve or reject when reviewing a partner application.');
  }

  const application = await loadPartnerApplication(applicationId);
  if (!application) {
    fail(404, 'The selected partner application could not be found.');
  }

  const currentStatus = sanitizeText(application.status, PARTNER_APPLICATION_STATUS.PENDING);
  if (decision === 'approve' && currentStatus === PARTNER_APPLICATION_STATUS.APPROVED) {
    return json(200, {
      data: {
        applicationId,
        approvedByUid: sanitizeOptionalText(application.approvedByUid),
        decision,
        restaurantId: sanitizeOptionalText(application.restaurantId),
        role: 'restaurant',
        tokenRefreshRequired: true,
      },
    });
  }
  if (decision === 'reject' && currentStatus === PARTNER_APPLICATION_STATUS.REJECTED) {
    return json(200, {
      data: {
        applicationId,
        approvedByUid: sanitizeOptionalText(application.approvedByUid),
        decision,
        restaurantId: sanitizeOptionalText(application.restaurantId),
        role: 'customer',
        tokenRefreshRequired: false,
      },
    });
  }
  if (currentStatus !== PARTNER_APPLICATION_STATUS.PENDING) {
    fail(412, `This partner application has already been reviewed as ${currentStatus}.`);
  }

  const reviewedAt = nowIso();
  let restaurantId: string | null = null;
  if (decision === 'approve') {
    restaurantId = sanitizeText(application.restaurantId) || crypto.randomUUID();

    const { data: payoutRow, error: payoutLookupError } = await serviceClient
      .from('RestaurantPayout')
      .select('id,restaurantId,bankCode,accountNumber,paystackSubaccountCode,status')
      .eq('uid', applicationId)
      .maybeSingle();

    if (payoutLookupError) {
      throw new Error(payoutLookupError.message);
    }

    const activationPlan = resolvePayoutActivationPlan(payoutRow);
    if (activationPlan.action === 'blocked') {
      fail(activationPlan.httpStatus, activationPlan.message);
    }

    let subaccountCode: string;
    let resolvedAccountName: string | null = null;

    if (activationPlan.action === 'reuse') {
      subaccountCode = activationPlan.subaccountCode;
    } else {
      try {
        // Resolve first: a bad account number must fail before a subaccount exists.
        const resolved = await resolvePaystackBankAccount({
          accountNumber: payoutRow!.accountNumber,
          bankCode: payoutRow!.bankCode,
        });
        // The shared helper reports a missing name rather than throwing, so the
        // partner-facing onboarding path can answer 422. Approval wants the hard
        // failure resolveBankAccount used to raise before it was consolidated.
        if (!resolved.accountName) {
          fail(500, 'Paystack resolved the bank account but returned no account name.');
        }
        const created = await createPaystackSubaccount({
          accountNumber: payoutRow!.accountNumber,
          bankCode: payoutRow!.bankCode,
          businessName: sanitizeText(application.restaurantName, 'FEASTY partner'),
        });
        subaccountCode = created.subaccountCode;
        resolvedAccountName = resolved.accountName;
      } catch (error) {
        // Record the real failure reason on the payout row so the admin
        // reviewer can see why activation failed, then let the throw unwind
        // before the role grant. Never log payoutRow itself — it carries the
        // full account number.
        const { error: payoutFailureError } = await serviceClient
          .from('RestaurantPayout')
          .update({
            status: 'failed',
            lastError: error instanceof Error ? error.message : String(error),
            updatedAt: reviewedAt,
          })
          .eq('id', payoutRow!.id);
        if (payoutFailureError) {
          // Don't let a failed DB write mask the original Paystack error —
          // log it separately and still throw the original below.
          console.error('Failed to record payout activation failure.', payoutFailureError);
        }
        throw error;
      }
    }

    // One activation write serves both paths — a reused code re-asserts 'active'
    // (a prior run may have left the row 'failed' after minting the code), and a
    // freshly created one is persisted here rather than inside the try block.
    // restaurantId is set here too — the KYC spec defines it as "set on
    // approval", and this row is no longer looked up by restaurantId, so this
    // write is the only place it lands on RestaurantPayout.
    const { error: payoutActivationError } = await serviceClient
      .from('RestaurantPayout')
      .update({
        paystackSubaccountCode: subaccountCode,
        status: 'active',
        lastError: null,
        restaurantId,
        updatedAt: reviewedAt,
        ...(resolvedAccountName ? { resolvedAccountName } : {}),
      })
      .eq('id', payoutRow!.id);

    if (payoutActivationError) {
      throw new Error(payoutActivationError.message);
    }

    await syncUserRoleState(applicationId, 'restaurant', context.uid, {
      accountDisabled: false,
      disabledAt: null,
      disabledByUid: null,
      lastPrivilegedRole: 'restaurant',
      restaurantId,
      restaurantLinkedAt: reviewedAt,
      restaurantLinkSource: 'partner_application_approved',
      restaurantName: sanitizeText(application.restaurantName, 'Restaurant'),
    });
    await updateUserAccount(applicationId, {
      displayName: sanitizeText(application.contactName, application.email.split('@')[0]),
      phoneNumber: sanitizeText(application.phoneNumber),
      partnerApplicationStatus: PARTNER_APPLICATION_STATUS.APPROVED,
      partnerApplicationReviewedAt: reviewedAt,
      partnerApplicationRejectionReason: null,
      updatedAt: reviewedAt,
    });

    const { error: restaurantError } = await serviceClient.from('RestaurantRecord').upsert(
      {
        id: restaurantId,
        ownerId: applicationId,
        name: sanitizeText(application.restaurantName, 'Restaurant'),
        nameKey: buildNameKey(sanitizeText(application.restaurantName, 'Restaurant')),
        cuisine: sanitizeOptionalText(application.cuisine),
        address: sanitizeOptionalText(application.address),
        description: sanitizeOptionalText(application.description) ?? '',
        image: '',
        logoImage: sanitizeOptionalText(application.logoImage) ?? '',
        menu: [],
        deliveryFee: 0,
        deliveryRadiusKm: 12,
        deliveryTime: sanitizeOptionalText(application.deliveryTime) ?? DEFAULT_DELIVERY_TIME,
        latitude: application.latitude ?? null,
        longitude: application.longitude ?? null,
        minOrder: 0,
        // Delivery is opt-in — restaurant enables its own delivery later.
        supportsDelivery: false,
        supportsPickup: true,
        isOpen: true,
        isPublished: false,
        paystackSubaccountCode: subaccountCode,
        updatedAt: reviewedAt,
      },
      { onConflict: 'id' }
    );

    if (restaurantError) {
      throw new Error(restaurantError.message);
    }

    await broadcastRestaurantsChanged({ restaurantId });

    const { error: approvalError } = await serviceClient.from('RestaurantApproval').upsert(
      {
        restaurantId,
        // Approval and publication are separate concerns: the restaurant is
        // approved here but stays isPublished=false until it completes setup
        // and goes live. Order placement refuses any restaurant whose
        // approval row is not 'approved', so this write is what lets an
        // approved restaurant take orders at all.
        status: 'approved',
        approvedByUid: context.uid,
        approvedAt: reviewedAt,
        updatedAt: reviewedAt,
      },
      { onConflict: 'restaurantId' }
    );

    if (approvalError) {
      throw new Error(approvalError.message);
    }

    const { error: applicationError } = await serviceClient
      .from('PartnerApplicationRecord')
      .update({
        approvedByUid: context.uid,
        rejectionReason: null,
        reviewedAt,
        restaurantId,
        status: PARTNER_APPLICATION_STATUS.APPROVED,
        updatedAt: reviewedAt,
      })
      .eq('id', applicationId);

    if (applicationError) {
      throw new Error(applicationError.message);
    }
  } else {
    const { error: applicationError } = await serviceClient
      .from('PartnerApplicationRecord')
      .update({
        approvedByUid: context.uid,
        rejectionReason: rejectionReason ?? 'Partner application rejected by admin review.',
        reviewedAt,
        status: PARTNER_APPLICATION_STATUS.REJECTED,
        updatedAt: reviewedAt,
      })
      .eq('id', applicationId);

    if (applicationError) {
      throw new Error(applicationError.message);
    }

    await updateUserAccount(applicationId, {
      partnerApplicationStatus: PARTNER_APPLICATION_STATUS.REJECTED,
      partnerApplicationReviewedAt: reviewedAt,
      partnerApplicationRejectionReason: rejectionReason ?? 'Partner application rejected by admin review.',
      updatedAt: reviewedAt,
    });
  }

  await createAuditEntry(
    context.uid,
    decision === 'approve' ? 'partner_application_approved' : 'partner_application_rejected',
    'partner_application',
    applicationId,
    {
      rejectionReason: rejectionReason ?? null,
      restaurantId,
    }
  );
  await notifyUsers([applicationId], {
    title: decision === 'approve' ? 'Partner application approved' : 'Partner application update',
    body:
      decision === 'approve'
        ? 'Your partner application was approved. Sign in to complete your restaurant setup.'
        : rejectionReason ?? 'Your partner application was rejected by admin review.',
    data: buildNotificationData({
      app: 'partner',
      restaurantId,
      routeKey: decision === 'approve' ? 'partner_profile' : 'partner_login',
      status: decision === 'approve' ? PARTNER_APPLICATION_STATUS.APPROVED : PARTNER_APPLICATION_STATUS.REJECTED,
      type: 'application_reviewed',
    }),
  });

  return json(200, {
    data: {
      applicationId,
      approvedByUid: decision === 'approve' ? context.uid : null,
      decision,
      restaurantId,
      role: decision === 'approve' ? 'restaurant' : 'customer',
      tokenRefreshRequired: decision === 'approve',
    },
  });
};

const adminGetDashboardSnapshot: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);
  const [usersResult, restaurantsResult, ordersResult, ridersResult, featureFlags, attentionResult] = await Promise.all([
    serviceClient
      .from('UserAccount')
      .select(USER_ACCOUNT_COLUMNS)
      .order('createdAt', { ascending: false }),
    serviceClient
      .from('RestaurantRecord')
      .select(RESTAURANT_COLUMNS)
      .order('updatedAt', { ascending: false }),
    serviceClient
      .from('CustomerOrder')
      .select(CUSTOMER_ORDER_COLUMNS)
      .order('createdAt', { ascending: false }),
    serviceClient
      .from('DispatchRiderRecord')
      .select(DISPATCH_RIDER_COLUMNS)
      .order('updatedAt', { ascending: false }),
    loadFeatureFlagMap(),
    // Its own query, not a filter over the orders above: that select is capped
    // (PostgREST max rows), so an old flagged order past the cap would vanish
    // from the one list that exists to surface it.
    serviceClient
      .from('CustomerOrder')
      .select(CUSTOMER_ORDER_COLUMNS)
      .eq('needsAttention', true)
      .order('createdAt', { ascending: false }),
  ]);

  if (usersResult.error || restaurantsResult.error || ordersResult.error || ridersResult.error || attentionResult.error) {
    throw new Error(
      usersResult.error?.message ??
        restaurantsResult.error?.message ??
        ordersResult.error?.message ??
        ridersResult.error?.message ??
        attentionResult.error?.message ??
        'Failed to load admin dashboard snapshot.'
    );
  }

  const users = (usersResult.data ?? []) as UserAccountRow[];
  const rolesByUserId = await loadUserRoles(users.map((user) => user.uid));
  const restaurants = (restaurantsResult.data ?? []) as RestaurantRecordRow[];
  const allOrders = await Promise.all(
    ((ordersResult.data ?? []) as CustomerOrderRow[]).map((order) => maybeExpireUnpaidOrder(order))
  );
  // The reporting feed (counts, revenue, the orders table) stays clean of closed
  // and unpaid orders. The attention list does not: a late payment on a
  // cancelled order or a refund to return by hand on a rejected one is exactly
  // what an admin must see, and the reporting filter used to hide them.
  const orders = allOrders.filter(isOrderCleanForReporting);
  // Prefer the copy the lazy expiry above may just have settled, so one order
  // never shows two statuses on the same screen.
  const settledById = new Map(allOrders.map((order) => [order.id, order]));
  const attentionOrders = selectAttentionOrders(
    ((attentionResult.data ?? []) as CustomerOrderRow[]).map((order) => settledById.get(order.id) ?? order)
  );
  // Every cancelled, rejected and failed-delivery order the snapshot loaded, with
  // no cut-off: the console's longest range is "All time". `orders` above leaves them out on purpose
  // (never paid or never served, so never revenue), but leaving them out
  // ENTIRELY made 119 of 132 production orders invisible (2026-11-17): a
  // customer's cancellation or a restaurant's rejection could only be found by
  // typing its exact id. They travel as their own list so the money figures stay
  // clean. No items or courier are loaded for them: a closed order's row needs
  // its status, reason, restaurant and amount, not its basket.
  const closedOrders = allOrders.filter((order) => FAILED_ORDER_STATUSES.has(normalizeOrderStatus(order.status)));
  const riders = (ridersResult.data ?? []) as DispatchRiderRow[];
  const orderRelations = await loadOrderRelations([
    ...new Set([...orders, ...attentionOrders].map((order) => order.id)),
  ]);
  const toSnapshot = (order: CustomerOrderRow) =>
    toOrderSnapshotResponse(
      order,
      orderRelations.itemsByOrderId.get(order.id) ?? [],
      orderRelations.assignmentsByOrderId.get(order.id) ?? null
    );
  const { data: restaurantApprovals, error: restaurantApprovalError } = await serviceClient
    .from('RestaurantApproval')
    .select(RESTAURANT_APPROVAL_COLUMNS)
    .in(
      'restaurantId',
      restaurants.map((restaurant) => restaurant.id)
    );

  if (restaurantApprovalError) {
    throw new Error(restaurantApprovalError.message);
  }

  const approvalByRestaurantId = new Map(
    ((restaurantApprovals ?? []) as RestaurantApprovalRow[]).map((approval) => [approval.restaurantId, approval])
  );

  return json(200, {
    data: {
      attentionOrders: attentionOrders.map(toSnapshot),
      closedOrders: closedOrders.map((order) => toOrderSnapshotResponse(order, [], null)),
      dispatchProfiles: riders.map((rider) => buildDispatchRiderResponse(rider)),
      orders: orders.map(toSnapshot),
      restaurants: restaurants.map((restaurant) => ({
        ...buildRestaurantResponse(restaurant, approvalByRestaurantId.get(restaurant.id) ?? null),
        // Admin-only surface (Task 14 / E3): kept out of the shared wire shape
        // so it never reaches partner/customer reads.
        missedOrderCount: restaurant.missedOrderCount ?? 0,
      })),
      featureFlags,
      users: users.map((user) => buildUserAccountResponse(user, rolesByUserId.get(user.uid) ?? [])),
    },
  });
};

// Keys of the order-level `payment` JSON that are safe to show an admin.
// Anything else (raw gateway payloads, authorization URLs, codes) is dropped.
const ADMIN_ORDER_PAYMENT_KEYS = [
  'method',
  'status',
  'provider',
  'reference',
  'channel',
  'capturedAmount',
  'refundAmount',
  'refundedAt',
  'paidAt',
  // The Paystack refund's progress (status, attempt, Paystack's reason on a
  // failure): what the order page shows next to "Refund via Paystack".
  'refundExecution',
] as const;

// Event `details` are free-form JSON written by many call sites. Drop anything
// that looks like a credential before it reaches the admin UI.
const SENSITIVE_DETAIL_KEY = /code|otp|hash|secret|token|password/i;

const stripSensitiveDetails = (details: unknown): Record<string, unknown> | null => {
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    return null;
  }
  const entries = Object.entries(details as Record<string, unknown>).filter(
    ([key]) => !SENSITIVE_DETAIL_KEY.test(key)
  );
  return entries.length > 0 ? Object.fromEntries(entries) : null;
};

/**
 * Admin drill-down for a single order. Unlike the dashboard snapshot this does
 * NOT filter through isOrderCleanForReporting, so cancelled / rejected /
 * failed-delivery and unpaid prepaid orders are reachable. Read-only: it never
 * runs the unpaid-order expiry side effect.
 */
const adminGetOrderDetail: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const orderId = sanitizeText(data.orderId);
  if (!orderId || orderId.length > 128) {
    fail(400, 'An order id is required.');
  }

  const { data: order, error: orderError } = await serviceClient
    .from('CustomerOrder')
    .select(CUSTOMER_ORDER_COLUMNS)
    .eq('id', orderId)
    .maybeSingle<CustomerOrderRow>();
  if (orderError) {
    throw new Error(orderError.message);
  }
  if (!order) {
    fail(404, 'Order not found.');
  }

  const [relations, paymentsResult, customerResult] = await Promise.all([
    loadOrderRelations([order.id]),
    serviceClient
      .from('PaymentTransaction')
      .select(
        'id,reference,status,gatewayStatus,amount,currency,provider,method,channel,settlementMode,lastError,paidAt,failedAt,createdAt'
      )
      .eq('orderId', order.id)
      .order('createdAt', { ascending: true }),
    serviceClient
      .from('UserAccount')
      .select('uid,email,displayName,phoneNumber')
      .eq('uid', order.customerId)
      .maybeSingle<{ uid: string; email: string | null; displayName: string | null; phoneNumber: string | null }>(),
  ]);
  if (paymentsResult.error) {
    throw new Error(paymentsResult.error.message);
  }
  if (customerResult.error) {
    throw new Error(customerResult.error.message);
  }

  // Reuse the shared snapshot shape (items, assignment, status normalisation),
  // then replace the pieces that need admin-specific redaction.
  const snapshot = toOrderSnapshotResponse(
    order,
    relations.itemsByOrderId.get(order.id) ?? [],
    relations.assignmentsByOrderId.get(order.id) ?? null,
    []
  );

  const payment = (order.payment ?? {}) as Record<string, unknown>;
  const safePayment = Object.fromEntries(
    ADMIN_ORDER_PAYMENT_KEYS.filter((key) => payment[key] !== undefined && payment[key] !== null).map((key) => [
      key,
      payment[key],
    ])
  );

  const customer = customerResult.data;
  const payments = (paymentsResult.data ?? []) as Array<Record<string, unknown>>;

  return json(200, {
    data: {
      order: {
        ...snapshot,
        payment: safePayment,
        // Proof-of-delivery state only; the code itself is customer-only.
        deliveryCodeVerifiedAt: order.deliveryCodeVerifiedAt ?? null,
        deliveryCodeAttempts: order.deliveryCodeAttempts ?? 0,
        customer: {
          uid: order.customerId,
          displayName: sanitizeOptionalText(customer?.displayName),
          email: sanitizeOptionalText(customer?.email),
          phoneNumber: sanitizeOptionalText(customer?.phoneNumber),
        },
        payments: payments.map((payment) => ({
          amount: Number(payment.amount ?? 0),
          channel: payment.channel ?? null,
          createdAt: payment.createdAt ?? null,
          currency: payment.currency ?? null,
          failedAt: payment.failedAt ?? null,
          gatewayStatus: payment.gatewayStatus ?? null,
          id: payment.id,
          lastError: payment.lastError ?? null,
          method: payment.method ?? null,
          paidAt: payment.paidAt ?? null,
          provider: payment.provider ?? null,
          reference: payment.reference,
          settlementMode: payment.settlementMode ?? null,
          status: payment.status,
        })),
        events: (relations.eventsByOrderId.get(order.id) ?? []).map((event) => ({
          actorUid: sanitizeOptionalText(event.actorUid),
          createdAt: event.createdAt ?? null,
          details: stripSensitiveDetails(event.details),
          eventType: event.eventType,
          id: event.id,
          note: sanitizeOptionalText(event.note),
        })),
      },
    },
  });
};

const PAYOUT_WINDOW_DAYS = 30;
const PAYOUT_PAGE_SIZE = 1000;
// A hard stop so a runaway table cannot make one admin read unbounded.
const PAYOUT_MAX_PAGES = 20;

/**
 * Admin visibility into where each restaurant's money goes. Orders are split
 * only when RestaurantRecord.paystackSubaccountCode is set; otherwise the
 * platform receives the whole payment ('manual' settlement) and nothing
 * surfaced that. Returns booleans and totals only -- never the subaccount
 * code, bank code, or account numbers.
 */
const adminGetRestaurantPayouts: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);

  const since = new Date(Date.now() - PAYOUT_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const [restaurantsResult, payoutsResult] = await Promise.all([
    serviceClient
      .from('RestaurantRecord')
      .select('id,ownerId,name,isPublished,pausedUntil,paystackSubaccountCode')
      .order('name', { ascending: true }),
    serviceClient.from('RestaurantPayout').select('uid,restaurantId,status,paystackSubaccountCode,lastError,updatedAt'),
  ]);
  if (restaurantsResult.error) {
    throw new Error(restaurantsResult.error.message);
  }
  if (payoutsResult.error) {
    throw new Error(payoutsResult.error.message);
  }

  // What each restaurant is OWED, read from the orders rather than the payment
  // ledger. Summing PaymentTransaction 'paid' rows at their gross amount counted
  // the platform fee, the tip and a FEASTY rider's delivery fee as restaurant
  // money, and kept counting orders whose payment was later refunded (a refund
  // is recorded on the order only, the ledger row stays 'paid') or that the
  // restaurant rejected. restaurantOwedForOrder counts the restaurant's share of
  // DELIVERED orders whose payment is still paid as owed, and paid orders still
  // in progress as pending (shown apart: they may yet be rejected or cancelled).
  // failed_delivery, cancelled, rejected and refunded count in neither. The
  // split / manual mode the checkout stamped on the order's payment is kept so
  // the page can still say who holds the money.
  const owedEntries: PaidTransactionInput[] = [];
  const payoutEntries: RestaurantOwedEntry[] = [];
  for (let page = 0; page < PAYOUT_MAX_PAGES; page += 1) {
    const { data, error } = await serviceClient
      .from('CustomerOrder')
      .select('id,restaurantId,status,payment,pricing')
      .eq('payment->>status', 'paid')
      .gte('createdAt', since)
      .order('createdAt', { ascending: false })
      .range(page * PAYOUT_PAGE_SIZE, (page + 1) * PAYOUT_PAGE_SIZE - 1);
    if (error) {
      throw new Error(error.message);
    }
    const rows = (data ?? []) as CustomerOrderRow[];
    for (const row of rows) {
      const entry = restaurantOwedForOrder({ ...row, status: normalizeOrderStatus(row.status) });
      if (entry) {
        payoutEntries.push(entry);
        if (entry.kind === 'owed') {
          owedEntries.push(entry);
        }
      }
    }
    if (rows.length < PAYOUT_PAGE_SIZE) {
      break;
    }
  }

  const restaurants = (restaurantsResult.data ?? []) as PayoutRestaurantInput[];
  const profiles = (payoutsResult.data ?? []) as PayoutProfileInput[];
  const { byRestaurant, platform } = summarizeSettlement(owedEntries);
  const pending = summarizePendingPayouts(payoutEntries);
  const now = new Date();
  // Rider pay: who delivers each restaurant's orders. Both reads are tolerant
  // (fall back to 'restaurant' / off), so this page keeps working before the
  // rider-pay migration adds the column.
  const [deliveryProviders, platformDispatchEnabled] = await Promise.all([
    loadRestaurantDeliveryProviders(restaurants.map((restaurant) => restaurant.id)),
    loadPlatformDispatchEnabled(),
  ]);

  return json(200, {
    data: {
      deliveryProviders: Object.fromEntries(deliveryProviders),
      platformDispatchEnabled,
      platformPending: pending.platform,
      platformSettlement: platform,
      restaurants: restaurants.map((restaurant) => ({
        ...buildRestaurantPayoutRow(restaurant, findPayoutProfile(restaurant, profiles), byRestaurant.get(restaurant.id), now),
        pending: pending.byRestaurant.get(restaurant.id) ?? { amount: 0, count: 0 },
      })),
      windowDays: PAYOUT_WINDOW_DAYS,
    },
  });
};

const adminGetRiderRoster: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);

  const { data: riders, error } = await serviceClient
    .from('DispatchRiderRecord')
    .select('id,displayName,status,zone,vehicleType,verificationStatus,acceptanceRate,activeLoad,completedTrips,updatedAt')
    .order('displayName', { ascending: true })
    .limit(500);
  if (error) {
    throw new Error(error.message);
  }
  const roster = (riders ?? []) as RiderRosterInput[];

  // Only the freshness stamp is read -- never the coordinates.
  const liveByRiderId = new Map<string, string>();
  if (roster.length > 0) {
    // No `.in()` filter: the table only holds currently-pinging riders, and a
    // few hundred ids in the query string would risk the URL length limit.
    const { data: live, error: liveError } = await serviceClient
      .from('rider_live_location')
      .select('rider_id,updated_at')
      .limit(1000);
    if (liveError) {
      throw new Error(liveError.message);
    }
    for (const row of (live ?? []) as Array<{ rider_id: string; updated_at: string }>) {
      liveByRiderId.set(row.rider_id, row.updated_at);
    }
  }

  const nowMs = Date.now();
  return json(200, {
    data: {
      riders: roster.map((rider) => buildRiderRosterRow(rider, liveByRiderId.get(rider.id) ?? null, nowMs)),
    },
  });
};

const adminGetAccessOverview: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);
  const { data: users, error } = await serviceClient
    .from('UserAccount')
    .select(USER_ACCOUNT_COLUMNS)
    .order('createdAt', { ascending: false });

  if (error) {
    throw new Error(error.message);
  }

  const userRows = (users ?? []) as UserAccountRow[];
  const rolesByUserId = await loadUserRoles(userRows.map((user) => user.uid));

  return json(200, {
    data: {
      users: userRows.map((user) => buildUserAccountResponse(user, rolesByUserId.get(user.uid) ?? [])),
    },
  });
};

const adminGetRiskEvents: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const riskEvents = await loadRiskEvents({
    eventType: sanitizeOptionalText(data.eventType),
    limit: parseInteger(data.limit, 50),
    offset: parseInteger(data.offset, 0),
    severity: sanitizeOptionalText(data.severity),
    subjectId: sanitizeOptionalText(data.subjectId),
    subjectType: sanitizeOptionalText(data.subjectType),
  });

  return json(200, {
    data: {
      riskEvents: riskEvents.map((event: RiskEventRow) => {
        const metadata = event.metadata ?? {};
        const paymentReference =
          typeof metadata.paymentReference === 'string'
            ? metadata.paymentReference
            : event.subjectType === 'payment'
              ? event.subjectId
              : null;
        const paymentId =
          typeof metadata.paymentId === 'string'
            ? metadata.paymentId
            : typeof metadata.payment_id === 'string'
              ? metadata.payment_id
              : null;

        return {
          ...event,
          metadata,
          paymentId,
          paymentReference,
        };
      }),
    },
  });
};

/**
 * How many audit rows one page may carry.
 *
 * Capped rather than trusted: `limit` arrives from the client, and an
 * uncapped page size on an append-only table that only grows is a way to ask
 * the database for every privileged action ever taken, in one request.
 */
const AUDIT_LOG_MAX_LIMIT = 100;

/**
 * Read the admin audit trail.
 *
 * WHY THIS EXISTS. Every privileged mutation has written a row to
 * AdminAuditLog since the console was built -- approvals, role grants, access
 * changes, publish toggles -- and nothing could read them. There was no action
 * on ADMIN_ACTIONS that returned them and no screen that showed them, so the
 * answer to "who approved this restaurant" existed and was unreachable without
 * direct database access. A record nobody can consult does not satisfy the
 * obligation that made it worth writing.
 *
 * Read-only by construction. There is no update or delete counterpart here and
 * there should never be one: the table is service-role only precisely so that
 * an admin client cannot edit its own history.
 */
const adminGetAuditLog: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);

  const limit = Math.min(Math.max(parseInteger(data.limit, 50), 1), AUDIT_LOG_MAX_LIMIT);
  const offset = Math.max(parseInteger(data.offset, 0), 0);
  const action = sanitizeOptionalText(data.action);
  const actorUid = sanitizeOptionalText(data.actorUid);
  const targetType = sanitizeOptionalText(data.targetType);
  const targetId = sanitizeOptionalText(data.targetId);

  let query = serviceClient
    .from('AdminAuditLog')
    .select('id,actorUid,action,targetType,targetId,details,createdAt')
    // Newest first is the default question this table answers. The matching
    // index arrives with 20260918_admin_audit_log.sql; without it this sorts
    // the whole table on every page.
    .order('createdAt', { ascending: false })
    // Inclusive on both ends, hence the -1: `range(0, 49)` is fifty rows.
    .range(offset, offset + limit - 1);

  if (action) {
    query = query.eq('action', action);
  }
  if (actorUid) {
    query = query.eq('actorUid', actorUid);
  }
  if (targetType) {
    query = query.eq('targetType', targetType);
  }
  if (targetId) {
    query = query.eq('targetId', targetId);
  }

  const { data: rows, error } = await query;

  if (error) {
    throw new Error(error.message);
  }

  const entries = (rows ?? []) as Array<{
    actorUid?: string | null;
    action: string;
    createdAt: string;
    details?: Record<string, unknown> | null;
    id: string;
    targetId?: string | null;
    targetType: string;
  }>;

  // A log of raw uids is technically complete and practically unreadable --
  // the reviewer would have to look up every actor by hand to answer the one
  // question they came with. One batched lookup turns the page into names.
  const actorUids = [...new Set(entries.map((entry) => entry.actorUid).filter((uid): uid is string => Boolean(uid)))];
  const actorsByUid = new Map<string, { displayName: string | null; email: string | null }>();

  if (actorUids.length > 0) {
    const { data: actors, error: actorsError } = await serviceClient
      .from('UserAccount')
      .select('uid,email,displayName')
      .in('uid', actorUids);

    if (actorsError) {
      // Deliberately not fatal. The audit entries themselves are the record;
      // failing the whole read because the display names could not be resolved
      // would hide the history to protect a convenience.
      console.warn('Audit log actor lookup failed; returning uids only.', actorsError.message);
    } else {
      for (const actor of (actors ?? []) as Array<{ displayName?: string | null; email?: string | null; uid: string }>) {
        actorsByUid.set(actor.uid, {
          displayName: sanitizeOptionalText(actor.displayName),
          email: sanitizeOptionalText(actor.email),
        });
      }
    }
  }

  return json(200, {
    data: {
      entries: entries.map((entry) => ({
        ...entry,
        actorDisplayName: entry.actorUid ? (actorsByUid.get(entry.actorUid)?.displayName ?? null) : null,
        actorEmail: entry.actorUid ? (actorsByUid.get(entry.actorUid)?.email ?? null) : null,
        details: entry.details ?? {},
      })),
      // The caller asked for `limit` and got `entries.length`. Equality means
      // there is probably another page; it is a hint for a "load more" control,
      // not a count, because counting an append-only table on every read costs
      // more than the read itself.
      hasMore: entries.length === limit,
      limit,
      offset,
    },
  });
};

const adminListFeatureFlags: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);

  return json(200, {
    data: {
      featureFlags: await listFeatureFlags(),
    },
  });
};

const adminUpsertFeatureFlag: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);

  const featureFlag = await upsertFeatureFlag({
    description: sanitizeOptionalText(data.description),
    enabled: data.enabled === true,
    key: sanitizeText(data.key),
  });

  return json(200, {
    data: {
      featureFlag,
    },
  });
};

const adminGetOperationalAlerts: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);

  const operationalAlerts = await loadOperationalAlerts({
    alertType: sanitizeOptionalText(data.alertType),
    limit: parseInteger(data.limit, 50),
    offset: parseInteger(data.offset, 0),
    severity: sanitizeOptionalText(data.severity),
    subjectId: sanitizeOptionalText(data.subjectId),
    subjectType: sanitizeOptionalText(data.subjectType),
    includeResolved: data.includeResolved === true,
  });

  return json(200, {
    data: {
      operationalAlerts,
    },
  });
};

/**
 * Closes an operational alert. Alerts had no resolution at all, so an alert
 * raised in October was still listed weeks after the problem was fixed. If the
 * same condition is raised again later, the writer's upsert on dedupeKey
 * re-opens the row (see buildAlert in operationalAlerts.ts).
 */
const adminResolveOperationalAlert: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const alertId = sanitizeText(data.alertId);
  if (!alertId) {
    fail(400, 'An alert id is required.');
  }

  const result = await resolveOperationalAlert({ alertId, resolvedBy: context.uid });
  if (!result) {
    fail(404, 'The selected alert could not be found.');
  }

  if (!result.alreadyResolved) {
    await createAuditEntry(context.uid, 'operational_alert_resolved', 'operational_alert', alertId, {
      alertType: result.alert.alertType,
      dedupeKey: result.alert.dedupeKey,
      title: result.alert.title,
    });
  }

  return json(200, { data: result });
};

const supportGetInbox: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin', 'support']);
  const status = sanitizeText(data.status);
  const scope = sanitizeText(data.scope) || 'all';

  let query = serviceClient
    .from('SupportConversation')
    .select('*')
    .order('lastMessageAt', { ascending: false });
  if (status && isSupportStatus(status)) {
    query = query.eq('status', status);
  }
  if (scope === 'mine') {
    query = query.eq('assignedTo', context.uid);
  } else if (scope === 'unassigned') {
    query = query.is('assignedTo', null);
  }

  const { data: conversations, error } = await query.returns<SupportConversationRow[]>();
  if (error) {
    throw new Error(error.message);
  }

  const customerIds = Array.from(new Set((conversations ?? []).map((row) => row.customerId)));
  const accountsById = new Map<string, { displayName: string | null; email: string }>();
  if (customerIds.length > 0) {
    const { data: accounts, error: accountsError } = await serviceClient
      .from('UserAccount')
      .select('uid,displayName,email')
      .in('uid', customerIds)
      .returns<Array<{ uid: string; displayName: string | null; email: string }>>();
    if (accountsError) {
      throw new Error(accountsError.message);
    }
    for (const account of accounts ?? []) {
      accountsById.set(account.uid, { displayName: account.displayName, email: account.email });
    }
  }

  const rows = (conversations ?? []).map((row) => ({
    ...row,
    customerName:
      accountsById.get(row.customerId)?.displayName ??
      accountsById.get(row.customerId)?.email ??
      row.customerId,
  }));
  return json(200, { data: { conversations: rows } });
};

const supportGetConversation: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin', 'support']);
  const conversationId = sanitizeText(data.conversationId);
  if (!conversationId) {
    fail(400, 'A conversationId is required.');
  }

  const { data: conversation, error: convError } = await serviceClient
    .from('SupportConversation')
    .select('*')
    .eq('id', conversationId)
    .maybeSingle<SupportConversationRow>();
  if (convError) {
    throw new Error(convError.message);
  }
  if (!conversation) {
    fail(404, 'Conversation not found.');
  }

  const { data: messages, error: msgError } = await serviceClient
    .from('SupportMessage')
    .select('*')
    .eq('conversationId', conversationId)
    .order('createdAt', { ascending: true })
    .returns<SupportMessageRow[]>();
  if (msgError) {
    throw new Error(msgError.message);
  }
  return json(200, { data: { conversation, messages: messages ?? [] } });
};

const supportSendAgentReply: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin', 'support']);
  const conversationId = sanitizeText(data.conversationId);
  const body = sanitizeText(data.body);
  if (!conversationId) {
    fail(400, 'A conversationId is required.');
  }
  if (!body) {
    fail(400, 'A reply body is required.');
  }

  const { data: conversation, error: convError } = await serviceClient
    .from('SupportConversation')
    .select('*')
    .eq('id', conversationId)
    .maybeSingle<SupportConversationRow>();
  if (convError) {
    throw new Error(convError.message);
  }
  if (!conversation) {
    fail(404, 'Conversation not found.');
  }

  // Persist first so the reply is never lost, even if delivery fails.
  const message = await appendSupportMessage({
    conversationId: conversation.id,
    senderType: 'agent',
    senderId: context.uid,
    body,
  });

  // In-app: broadcast to the customer's thread and the inbox.
  await broadcastSupportThreadChanged(conversation.id, { messageId: message.id });
  await broadcastSupportInboxChanged({ conversationId: conversation.id });

  // Email (best-effort).
  let emailSent = false;
  const recipient = await loadUserEmailRecipient(conversation.customerId);
  if (recipient) {
    const html = buildTransactionalEmailHtml({
      heading: 'FEASTY Support replied',
      recipientName: recipient.displayName,
      lines: [body, 'Reply to this message inside the FEASTY app to continue the conversation.'],
    });
    const emailResult = await sendTransactionalEmail({
      to: recipient.email,
      subject: 'FEASTY Support',
      html,
    });
    emailSent = emailResult.sent;
  }

  // Push (best-effort).
  let pushSent = false;
  try {
    const pushResult = await sendPushNotificationsToUsers([conversation.customerId], {
      title: 'FEASTY Support',
      body: body.length > 120 ? `${body.slice(0, 117)}…` : body,
      // routeKey wins over path in the app's resolver, so the old
      // `routeKey: 'customer_profile'` opened Profile instead of the reply.
      data: buildNotificationData({ app: 'customer', routeKey: 'customer_support', type: 'support_reply' }),
    });
    pushSent = pushResult.sent > 0;
  } catch (error) {
    console.error('Support push delivery failed.', error);
  }

  await serviceClient
    .from('SupportMessage')
    .update({ emailSent, pushSent })
    .eq('id', message.id);

  return json(200, { data: { message: { ...message, emailSent, pushSent } } });
};

const supportSetConversationStatus: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin', 'support']);
  const conversationId = sanitizeText(data.conversationId);
  const status = sanitizeText(data.status);
  if (!conversationId) {
    fail(400, 'A conversationId is required.');
  }
  if (!status || !isSupportStatus(status)) {
    fail(400, 'A valid status is required.');
  }

  const { data: conversation, error } = await serviceClient
    .from('SupportConversation')
    .update({ status, updatedAt: new Date().toISOString() })
    .eq('id', conversationId)
    .select('*')
    .single<SupportConversationRow>();
  if (error || !conversation) {
    throw new Error(error?.message ?? 'Failed to update the conversation status.');
  }
  await broadcastSupportInboxChanged({ conversationId: conversation.id });
  return json(200, { data: { conversation } });
};

const supportAssignConversation: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin', 'support']);
  const conversationId = sanitizeText(data.conversationId);
  if (!conversationId) {
    fail(400, 'A conversationId is required.');
  }
  const assignToRaw = sanitizeText(data.assignTo);
  const assignTo = assignToRaw === 'me' ? context.uid : assignToRaw || null;

  const { data: conversation, error } = await serviceClient
    .from('SupportConversation')
    .update({ assignedTo: assignTo, updatedAt: new Date().toISOString() })
    .eq('id', conversationId)
    .select('*')
    .single<SupportConversationRow>();
  if (error || !conversation) {
    throw new Error(error?.message ?? 'Failed to assign the conversation.');
  }
  await broadcastSupportInboxChanged({ conversationId: conversation.id });
  return json(200, { data: { conversation } });
};

const broadcastList: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);
  const { data: broadcasts, error } = await serviceClient
    .from('Broadcast')
    .select('*')
    .order('createdAt', { ascending: false })
    .returns<BroadcastRow[]>();
  if (error) {
    throw new Error(error.message);
  }
  return json(200, { data: { broadcasts: broadcasts ?? [] } });
};

const broadcastGet: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const broadcastId = sanitizeText(data.id);
  if (!broadcastId) {
    fail(400, 'A broadcast id is required.');
  }
  const { data: broadcast, error } = await serviceClient
    .from('Broadcast')
    .select('*')
    .eq('id', broadcastId)
    .maybeSingle<BroadcastRow>();
  if (error) {
    throw new Error(error.message);
  }
  if (!broadcast) {
    fail(404, 'Broadcast not found.');
  }
  return json(200, { data: { broadcast } });
};

const broadcastPreviewAudience: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const category = sanitizeText(data.category) || 'transactional';
  const segment = (data.segment && typeof data.segment === 'object' ? data.segment : {}) as BroadcastSegment;
  const recipients = await resolveBroadcastAudience(segment, category);
  return json(200, { data: { recipientCount: recipients.length } });
};

const broadcastCreate: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const title = sanitizeText(data.title);
  if (!title) {
    fail(400, 'A title is required.');
  }
  const { channels, segment } = validateBroadcastComposition({
    category: data.category,
    channels: data.channels,
    segment: data.segment,
    emailSubject: data.emailSubject,
    emailBody: data.emailBody,
    pushTitle: data.pushTitle,
    pushBody: data.pushBody,
  });
  const { data: broadcast, error } = await serviceClient
    .from('Broadcast')
    .insert({
      title,
      category: data.category,
      channels,
      segment,
      emailSubject: sanitizeText(data.emailSubject) || null,
      emailBody: typeof data.emailBody === 'string' && data.emailBody.trim() ? data.emailBody : null,
      pushTitle: sanitizeText(data.pushTitle) || null,
      pushBody: sanitizeText(data.pushBody) || null,
      status: 'draft',
      createdByUid: context.uid,
    })
    .select('*')
    .single<BroadcastRow>();
  if (error || !broadcast) {
    throw new Error(error?.message ?? 'Failed to create the broadcast.');
  }
  return json(200, { data: { broadcast } });
};

const BROADCAST_STATUS_WORDS: Record<string, string> = {
  canceled: 'already canceled',
  draft: 'still a draft',
  failed: 'marked as failed',
  scheduled: 'scheduled',
  sending: 'already sending',
  sent: 'already sent',
};

/**
 * Answers a schedule or cancel whose conditional update matched no row.
 *
 * Both writes are conditional on the status they expect, because the
 * broadcast runner moves rows on its own (scheduled -> sending -> sent). The
 * list in the console can be minutes old, so "Cancel" on a row the runner has
 * already sent is an ordinary race, not a fault. It used to reach `.single()`
 * with zero rows and surface PostgREST's raw message as a 500. This reads the
 * row once more, on the failure path only, to say what it actually is.
 */
const refuseBroadcastInWrongStatus = async (broadcastId: string, attempted: 'schedule' | 'cancel'): Promise<never> => {
  const { data: current, error } = await serviceClient
    .from('Broadcast')
    .select('id,status')
    .eq('id', broadcastId)
    .maybeSingle<{ id: string; status: string }>();
  if (error) {
    throw new Error(error.message);
  }
  if (!current) {
    fail(404, 'The selected broadcast could not be found.');
  }
  const state = BROADCAST_STATUS_WORDS[current.status] ?? current.status;
  return fail(
    412,
    attempted === 'cancel'
      ? `Only a scheduled broadcast can be canceled, and this one is ${state}. Refresh to see its current status.`
      : `This broadcast is ${state}, so it cannot be sent or scheduled again. Refresh to see its current status.`
  );
};

const broadcastSchedule: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const broadcastId = sanitizeText(data.id);
  if (!broadcastId) {
    fail(400, 'A broadcast id is required.');
  }
  const scheduledAtRaw = sanitizeText(data.scheduledAt);
  if (scheduledAtRaw && Number.isNaN(new Date(scheduledAtRaw).getTime())) {
    fail(400, 'A valid scheduledAt timestamp is required.');
  }
  const scheduledAt = scheduledAtRaw ? new Date(scheduledAtRaw).toISOString() : new Date().toISOString();
  const { data: broadcast, error } = await serviceClient
    .from('Broadcast')
    .update({ status: 'scheduled', scheduledAt, updatedAt: new Date().toISOString() })
    .eq('id', broadcastId)
    .in('status', ['draft', 'scheduled', 'canceled', 'failed'])
    .select('*')
    .maybeSingle<BroadcastRow>();
  if (error) {
    throw new Error(error.message);
  }
  if (!broadcast) {
    return await refuseBroadcastInWrongStatus(broadcastId, 'schedule');
  }
  return json(200, { data: { broadcast } });
};

const broadcastCancel: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const broadcastId = sanitizeText(data.id);
  if (!broadcastId) {
    fail(400, 'A broadcast id is required.');
  }
  const { data: broadcast, error } = await serviceClient
    .from('Broadcast')
    .update({ status: 'canceled', updatedAt: new Date().toISOString() })
    .eq('id', broadcastId)
    .eq('status', 'scheduled')
    .select('*')
    .maybeSingle<BroadcastRow>();
  if (error) {
    throw new Error(error.message);
  }
  if (!broadcast) {
    return await refuseBroadcastInWrongStatus(broadcastId, 'cancel');
  }
  return json(200, { data: { broadcast } });
};

const promoList: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);
  const { data: promos, error } = await serviceClient
    .from('Promo')
    .select('*')
    .order('createdAt', { ascending: false })
    .returns<PromoRow[]>();
  if (error) {
    throw new Error(error.message);
  }
  const { data: stats, error: statsError } = await serviceClient.rpc('ebuy_promo_stats');
  if (statsError) {
    console.error('Promo stats lookup failed.', statsError);
  }
  // A FAILED STATS LOOKUP AND A GENUINELY IDLE PROMO MUST NOT LOOK THE SAME.
  //
  // The error was logged here and then discarded, and every promo was mapped
  // through `?? 0` regardless -- so an outage of ebuy_promo_stats serialised to
  // literal zeros that were byte-identical to a promo nobody had seen yet. An
  // operator reading "0 impressions" had no way to tell a dead campaign from a
  // dead query, and the client could not infer it either: an all-zero list is
  // also what a brand-new promo looks like.
  //
  // The distinction only exists at this point in the code, so it has to be
  // carried out of here explicitly.
  const statsAvailable = !statsError;
  const statById = new Map<string, {
    promoId: string; impressions: number; clicks: number;
    attributedOrders: number; attributedRevenue: number;
  }>(
    (stats ?? []).map((s: {
      promoId: string; impressions: number; clicks: number;
      attributedOrders: number; attributedRevenue: number;
    }) => [s.promoId, s]),
  );
  const withStats = (promos ?? []).map((p) => {
    // No metric fields at all when the lookup failed, rather than zeros. The
    // admin client already treats an absent metric as "stats unavailable" and
    // a present zero as a real zero, which is the whole point of omitting them.
    if (!statsAvailable) {
      return { ...p };
    }

    const s = statById.get(p.id);

    // `?? 0` is correct HERE and only here: the lookup succeeded, so a promo
    // with no row in it genuinely has no recorded events.
    return {
      ...p,
      impressions: s?.impressions ?? 0,
      clicks: s?.clicks ?? 0,
      attributedOrders: s?.attributedOrders ?? 0,
      attributedRevenue: s?.attributedRevenue ?? 0,
    };
  });
  return json(200, { data: { promos: withStats, statsAvailable } });
};

const promoCreate: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const title = sanitizeText(data.title);
  const body = sanitizeText(data.body);
  if (!title) {
    fail(400, 'A title is required.');
  }
  if (!body) {
    fail(400, 'A body is required.');
  }
  const { actionUrl, startsAt, endsAt, imageUrl, detailBody, terms, ctaLabel } =
    validatePromoComposition({
      actionUrl: data.actionUrl,
      startsAt: data.startsAt,
      endsAt: data.endsAt,
      imageUrl: data.imageUrl,
      detailBody: data.detailBody,
      terms: data.terms,
      ctaLabel: data.ctaLabel,
    });
  const { data: promo, error } = await serviceClient
    .from('Promo')
    .insert({
      title,
      body,
      actionUrl,
      startsAt,
      endsAt,
      imageUrl,
      detailBody,
      terms,
      ctaLabel,
      active: true,
      createdByUid: context.uid,
    })
    .select('*')
    .single<PromoRow>();
  if (error || !promo) {
    throw new Error(error?.message ?? 'Failed to create the promo.');
  }
  // Live push to every connected app; clients refetch the active set. A failed
  // broadcast must never fail the insert, so this is best-effort inside the helper.
  await broadcastPromosChanged({ id: promo.id });
  return json(200, { data: { promo } });
};

const promoSetActive: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const promoId = sanitizeText(data.id);
  if (!promoId) {
    fail(400, 'A promo id is required.');
  }
  if (typeof data.active !== 'boolean') {
    fail(400, 'An active flag is required.');
  }
  const { data: promo, error } = await serviceClient
    .from('Promo')
    .update({ active: data.active, updatedAt: new Date().toISOString() })
    .eq('id', promoId)
    .select('*')
    .single<PromoRow>();
  if (error || !promo) {
    throw new Error(error?.message ?? 'Failed to update the promo.');
  }
  await broadcastPromosChanged({ id: promo.id });
  return json(200, { data: { promo } });
};

/**
 * Publishes or unpublishes an already-approved restaurant without routing it
 * back through the application flow. Unpublishing only removes the
 * restaurant from discovery and blocks new order placement — it does not
 * touch any in-flight order. `placeCustomerOrder` (via
 * `prepareCustomerOrderDraft` in `_shared/domains/orders.ts`) already refuses
 * to accept a new order for an unpublished restaurant, so that guard is not
 * duplicated here.
 */
const adminSetRestaurantPublished: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const restaurantId = sanitizeText(data.restaurantId);
  if (!restaurantId) {
    fail(400, 'A restaurant id is required.');
  }
  if (typeof data.isPublished !== 'boolean') {
    fail(400, 'An isPublished flag is required.');
  }
  const isPublished = data.isPublished === true;
  const updatedAt = nowIso();

  // Only going live is gated; unpublishing must always work. The row is read
  // first because the rule is about what it will hold, and the coordinates are
  // not part of this request - this write leaves them as they are.
  if (isPublished) {
    const { data: currentRestaurant, error: currentError } = await serviceClient
      .from('RestaurantRecord')
      .select('id,isPublished,latitude,longitude')
      .eq('id', restaurantId)
      .maybeSingle<{ id: string; isPublished: boolean | null; latitude: number | null; longitude: number | null }>();

    if (currentError) {
      throw new Error(currentError.message);
    }
    if (!currentRestaurant) {
      fail(404, 'The selected restaurant could not be found.');
    }

    assertRestaurantLocationAllowsPublish(
      currentRestaurant,
      {
        isPublished: true,
        latitude: currentRestaurant.latitude,
        longitude: currentRestaurant.longitude,
      },
      {
        missing: ADMIN_RESTAURANT_LOCATION_REQUIRED_MESSAGE,
        outsideNigeria: ADMIN_RESTAURANT_OUTSIDE_NIGERIA_MESSAGE,
      }
    );
  }

  // APPROVE BEFORE PUBLISHING, not after.
  //
  // Publishing IS the approval: this records the decision on the approval row
  // (creating it if the partner made the store themselves) and answers
  // anything outstanding, so a published store can never be one order
  // placement then refuses. Done second, a throw here left the store visible
  // with a non-approved row -- the exact state that 412s every checkout --
  // and with no audit entry or broadcast to say it had happened. Done first, a
  // throw leaves the store approved and still hidden, which costs nobody a
  // sale and is what the admin's next click fixes. The restaurant is known to
  // exist by now: the pre-publish read above already 404'd otherwise.
  const clearedPublishRejection = isPublished
    ? await approveAndClearPublishReview(restaurantId, context.uid, updatedAt)
    : false;

  const { data: updatedRestaurant, error } = await serviceClient
    .from('RestaurantRecord')
    .update({ isPublished, updatedAt })
    .eq('id', restaurantId)
    .select('id,name,isPublished')
    .maybeSingle<{ id: string; isPublished: boolean; name: string }>();

  if (error) {
    throw new Error(error.message);
  }
  if (!updatedRestaurant) {
    fail(404, 'The selected restaurant could not be found.');
  }

  await createAuditEntry(
    context.uid,
    isPublished ? 'restaurant_published' : 'restaurant_unpublished',
    'restaurant',
    restaurantId,
    clearedPublishRejection ? { clearedPublishRejection, isPublished } : { isPublished }
  );

  // Task 5 made every client realtime-driven — this is what makes the
  // publish/unpublish state appear on open customer apps without a poll.
  await broadcastRestaurantsChanged({ restaurantId });

  // `restaurantId` and `isPublished` mirror exactly what the update above
  // just persisted (the `!updatedRestaurant` check already ruled out "no
  // such row"), so the response is built from those already-validated
  // locals rather than by re-reading the nullable query result — `deno
  // check` does not narrow `updatedRestaurant` past the `fail()` call above
  // (a known, tracked gap — see scripts/deno-check-baseline.txt — shared by
  // every other `fail(404, ...)`-then-use pattern in this file), so reading
  // its fields here would reintroduce that same class of error.
  return json(200, {
    data: {
      id: restaurantId,
      isPublished,
      name: updatedRestaurant?.name ?? null,
    },
  });
};

// ── Task 17 (G1): admin CRUD for the discount-code engine ──────────────────
// Distinct from promoList/promoCreate/promoSetActive above (those are marketing
// BANNERS). These manage PromoCode rows — the money-moving discount codes.

const PROMO_DISCOUNT_TYPES = ['percent', 'fixed', 'free_delivery'] as const;
const PROMO_FUNDING_SOURCES = ['platform', 'restaurant'] as const;

// Optional non-negative integer cap: absent/blank ⇒ null (unlimited); a present
// value must be a positive integer.
const parseOptionalCap = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const parsed = parseInteger(value, Number.NaN);
  if (!Number.isInteger(parsed) || parsed < 1) {
    fail(400, 'Usage caps must be a positive whole number, or left blank for unlimited.');
  }
  return parsed;
};

const parseOptionalIsoDate = (value: unknown, label: string): string | null => {
  const raw = sanitizeOptionalText(value);
  if (!raw) {
    return null;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    fail(400, `${label} must be a valid date.`);
  }
  return new Date(ms).toISOString();
};

const adminListPromoCodes: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);
  const { data, error } = await serviceClient
    .from('PromoCode')
    .select(`${PROMO_CODE_COLUMNS},createdAt,updatedAt`)
    .order('createdAt', { ascending: false })
    .returns<PromoCodeRow[]>();
  if (error) {
    throw new Error(error.message);
  }
  return json(200, { data: { promoCodes: data ?? [] } });
};

const adminCreatePromoCode: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);

  const code = normalizePromoCode(data.code);
  if (!code || code.length > 40) {
    fail(400, 'A promo code (up to 40 characters) is required.');
  }

  const type = sanitizeText(data.type);
  if (!(PROMO_DISCOUNT_TYPES as readonly string[]).includes(type)) {
    fail(400, 'Discount type must be percent, fixed, or free_delivery.');
  }

  const fundingSource = sanitizeText(data.fundingSource, 'platform');
  if (!(PROMO_FUNDING_SOURCES as readonly string[]).includes(fundingSource)) {
    fail(400, 'Funding source must be platform or restaurant.');
  }

  const value = roundCurrency(parseNumber(data.value, 0));
  if (!Number.isFinite(value) || value < 0) {
    fail(400, 'Discount value must be a non-negative number.');
  }
  if (type === 'percent' && value > 100) {
    fail(400, 'A percent discount cannot exceed 100.');
  }

  const minBasket = roundCurrency(parseNumber(data.minBasket, 0));
  if (!Number.isFinite(minBasket) || minBasket < 0) {
    fail(400, 'Minimum basket must be a non-negative number.');
  }

  const perUserCap = parseOptionalCap(data.perUserCap);
  const globalCap = parseOptionalCap(data.globalCap);
  const startsAt = parseOptionalIsoDate(data.startsAt, 'Start date');
  const endsAt = parseOptionalIsoDate(data.endsAt, 'End date');
  if (startsAt && endsAt && Date.parse(endsAt) < Date.parse(startsAt)) {
    fail(400, 'The end date must be after the start date.');
  }

  const restaurantId = sanitizeOptionalText(data.restaurantId);
  const isAutomatic = data.isAutomatic === true;
  const now = nowIso();

  const { data: created, error } = await serviceClient
    .from('PromoCode')
    .insert({
      code,
      type,
      value,
      minBasket,
      perUserCap,
      globalCap,
      startsAt,
      endsAt,
      restaurantId: restaurantId ?? null,
      fundingSource,
      isActive: data.isActive === false ? false : true,
      isAutomatic,
      createdByUid: context.uid,
      createdAt: now,
      updatedAt: now,
    })
    .select(`${PROMO_CODE_COLUMNS},createdAt,updatedAt`)
    .maybeSingle<PromoCodeRow>();

  if (error) {
    // 23505 = the UNIQUE(code) collision.
    if (sanitizeText((error as { code?: string }).code) === '23505') {
      fail(409, 'A promo code with that name already exists.');
    }
    throw new Error(error.message);
  }

  await createAuditEntry(context.uid, 'promo_code_created', 'promo_code', code, {
    type,
    fundingSource,
    value,
  });

  return json(200, { data: { promoCode: created } });
};

const adminSetPromoCodeActive: Handler = async ({ context, data }) => {
  ensureRole(context.role, ['admin']);
  const promoCodeId = sanitizeText(data.id);
  if (!promoCodeId) {
    fail(400, 'A promo code id is required.');
  }
  if (typeof data.isActive !== 'boolean') {
    fail(400, 'An isActive flag is required.');
  }

  const { data: updated, error } = await serviceClient
    .from('PromoCode')
    .update({ isActive: data.isActive, updatedAt: nowIso() })
    .eq('id', promoCodeId)
    .select(`${PROMO_CODE_COLUMNS},createdAt,updatedAt`)
    .maybeSingle<PromoCodeRow>();

  if (error) {
    throw new Error(error.message);
  }
  if (!updated) {
    fail(404, 'The selected promo code could not be found.');
  }

  await createAuditEntry(context.uid, data.isActive ? 'promo_code_activated' : 'promo_code_deactivated', 'promo_code', promoCodeId, {
    isActive: data.isActive,
  });

  return json(200, { data: { promoCode: updated } });
};

const adminGetDispatchOpsView: Handler = async ({ context }) => {
  ensureRole(context.role, ['admin']);

  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  // Open delivery orders for the "On the road now" list. Started inside the
  // same Promise.all as the SOS reads (no added latency on the nav poll) and
  // restricted to delivery orders: pickup orders never hold a rider. SQL narrows
  // to rider-held statuses; the exact normalized terminal filter + join happen
  // in buildInProgressDeliveries.
  const [assignmentsResult, sosResult, openOrdersResult] = await Promise.all([
    serviceClient
      .from('DeliveryAssignment')
      .select('orderId,courierId,courierName,assignedAt,dispatchOwnerId')
      .order('assignedAt', { ascending: false })
      .limit(50),
    serviceClient
      .from('DeliveryEvent')
      .select('id,orderId,eventType,actorUid,details,createdAt')
      .eq('eventType', 'sos_triggered')
      .gte('createdAt', since24h)
      .order('createdAt', { ascending: false })
      .limit(50),
    serviceClient
      .from('CustomerOrder')
      .select('id,status,restaurantName,updatedAt', { count: 'exact' })
      .eq('fulfillmentType', 'delivery')
      .in('status', [...RIDER_HELD_ORDER_STATUSES])
      .order('updatedAt', { ascending: false })
      // Safety net only: far above any realistic number of simultaneous
      // deliveries. If it is ever exceeded, keep the most recently updated
      // (live) rows rather than long-stale ones; the exact total is returned
      // as inProgressTotal so the page can say rows were left out.
      .limit(IN_PROGRESS_ORDER_LIMIT),
  ]);

  if (assignmentsResult.error) {
    throw new Error(assignmentsResult.error.message);
  }
  if (sosResult.error) {
    throw new Error(sosResult.error.message);
  }

  // The in-progress list is an add-on: if any of its reads fail, log it
  // server-side and OMIT `inProgress` (the page shows "Not available yet")
  // rather than failing the RPC, which would also take down the SOS card and
  // the nav SOS badge.
  let inProgress: ReturnType<typeof buildInProgressDeliveries> | undefined;
  let inProgressTotal: number | undefined;
  try {
    if (openOrdersResult.error) {
      throw new Error(openOrdersResult.error.message);
    }
    const openOrders = (openOrdersResult.data ?? []) as InProgressOrderInput[];
    let inProgressAssignments: InProgressAssignmentInput[] = [];
    // Batched so 500 uuids never build one very long request URL.
    for (const ids of chunk(openOrders.map((order) => order.id), IN_PROGRESS_ASSIGNMENT_CHUNK)) {
      const inProgressAssignmentsResult = await serviceClient
        .from('DeliveryAssignment')
        .select('orderId,courierId,courierName,assignedAt')
        .in('orderId', ids);
      if (inProgressAssignmentsResult.error) {
        throw new Error(inProgressAssignmentsResult.error.message);
      }
      inProgressAssignments.push(...((inProgressAssignmentsResult.data ?? []) as InProgressAssignmentInput[]));
    }
    inProgress = buildInProgressDeliveries(openOrders, inProgressAssignments);
    if (typeof openOrdersResult.count === 'number') inProgressTotal = openOrdersResult.count;
  } catch (error) {
    console.error('Dispatch in-progress lookup failed; omitting inProgress.', error);
  }

  return json(200, {
    data: {
      activeAssignments: assignmentsResult.data ?? [],
      ...(inProgress ? { inProgress } : {}),
      ...(inProgress && inProgressTotal !== undefined ? { inProgressTotal } : {}),
      sosEvents: sosResult.data ?? [],
    },
  });
};

export const adminDomain = defineRpcDomain<AuthenticatedRequestContext>({
  actions: ADMIN_ACTIONS,
  name: 'admin',
  anonymousHandlers: {
    bootstrapFirstAdmin,
  },
  handlers: {
    adminCreatePromoCode,
    adminForceCancelOrder,
    adminForceCompleteOrder,
    adminResolveOrderReport,
    adminResolveOperationalAlert,
    adminSendOrderRefund,
    adminGetAccessOverview,
    adminGetApprovalQueue,
    adminGetDashboardSnapshot,
    adminGetDispatchOpsView,
    adminGetOperationalAlerts,
    adminGetOrderDetail,
    adminGetRestaurantPayouts,
    adminGetRiderRoster,
    adminGetRiderPayouts,
    adminSetRestaurantDeliveryProvider,
    adminGetAuditLog,
    adminGetRiskEvents,
    adminListFeatureFlags,
    adminListPromoCodes,
    adminRejectRestaurantPublish,
    adminReviewDispatchApplication,
    adminReviewPartnerApplication,
    adminSetPromoCodeActive,
    adminSetRestaurantPublished,
    adminUpsertFeatureFlag,
    broadcastCancel,
    broadcastCreate,
    broadcastGet,
    broadcastList,
    broadcastPreviewAudience,
    broadcastSchedule,
    promoCreate,
    promoList,
    promoSetActive,
    supportAssignConversation,
    supportGetConversation,
    supportGetInbox,
    supportSendAgentReply,
    supportSetConversationStatus,
  },
});
