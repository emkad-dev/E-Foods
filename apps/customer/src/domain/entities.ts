import type { AppRole } from './roles';
import type { FulfillmentType, OrderStatus, PaymentMethod, PaymentStatus } from './orders';

type DocumentData = Record<string, unknown>;

export type CurrencyCode = 'NGN' | 'USD' | string;

export interface AddressRecord extends DocumentData {
  id?: string;
  address: string;
  shortAddress?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  label?: string | null;
  note?: string | null;
  isDefault?: boolean;
  /** Client-side only (checkout ignores it): the place name the pin came with. See domain/addressEntry.ts. */
  pinLabel?: string | null;
  /** Client-side only: the pin's own short name, so it is never confused with a nickname or typed text. */
  pinShortLabel?: string | null;
  /** Client-side only: whether `address` was filled in from the pin or typed by the customer. */
  addressTextSource?: 'pin' | 'typed';
}

export interface UserDocument extends DocumentData {
  uid: string;
  email: string;
  role: AppRole;
  emailVerified: boolean;
  displayName?: string;
  photoURL?: string;
  expoPushToken?: string;
  pushTokenUpdatedAt?: string;
  activeSessionId?: string | null;
  activeSessionUpdatedAt?: string | null;
  accountDisabled?: boolean;
  disabledAt?: string | null;
  disabledByUid?: string | null;
  lastPrivilegedRole?: AppRole | null;
  createdAt: string;
  updatedAt?: string;
}

export interface RestaurantDocument extends DocumentData {
  id: string;
  name: string;
  description?: string;
  image?: string;
  logoImage?: string | null;
  cuisine?: string;
  /** Only present on cards from customerGetRestaurantList. */
  cuisines?: string[];
  rating?: number;
  /**
   * From RestaurantRecord.ratingAverage/ratingCount (Task 12/E1), maintained
   * incrementally server-side on every customerSubmitOrderRating. Present on
   * both a card and a detail fetch, and never suppressed server-side.
   *
   * `ratingCount === 0` with a null average is an UNRATED restaurant, not a
   * zero-scored one. apps/customer/src/domain/restaurantRating.ts owns what may
   * be said about these two values — the rounding rule, the "New" presentation
   * and the requirement that the count always travels with the average — and
   * every customer surface renders them through it.
   */
  ratingAverage?: number | null;
  ratingCount?: number;
  deliveryTime?: string | number;
  openingTime?: string | null;
  closingTime?: string | null;
  minOrder?: number;
  deliveryFee?: number;
  deliveryRadiusKm?: number | null;
  address?: string;
  approvalStatus?: string | null;
  supportsPickup?: boolean;
  supportsDelivery?: boolean;
  isOpen?: boolean;
  isPublished?: boolean;
  latitude?: number | null;
  longitude?: number | null;
  /**
   * Present (possibly empty) on a full catalog entry or a single detail
   * fetch; entirely absent — not even `[]` — on a card from
   * customerGetRestaurantList. isRestaurantVisibleToCustomers in
   * restaurantAvailability.ts relies on this distinction: `undefined` means
   * "the server already applied the has-available-item filter", `[]`/present
   * means "check it here."
   */
  menu?: MenuCategoryDocument[];
  createdAt?: string;
  updatedAt?: string;
}

export interface MenuItemDocument extends DocumentData {
  id: string;
  name: string;
  description: string;
  price: number;
  image?: string;
  categoryId?: string;
  categoryLabel?: string;
  category?: string;
  isAvailable?: boolean;
  /** Timed sold-out: unorderable until this ISO time, then back on its own. */
  unavailableUntil?: string | null;
  modifierGroups?: ModifierGroupDocument[] | null;
}

export interface ModifierOptionDocument extends DocumentData {
  id: string;
  label?: string | null;
  priceDelta?: number | null;
  isAvailable?: boolean | null;
}

export interface ModifierGroupDocument extends DocumentData {
  id: string;
  label?: string | null;
  mode?: 'single' | 'multi' | string | null;
  required?: boolean | null;
  min?: number | null;
  max?: number | null;
  options?: ModifierOptionDocument[] | null;
}

export interface MenuCategoryDocument extends DocumentData {
  category: string;
  items: MenuItemDocument[];
}

export interface OrderItemDocument extends DocumentData {
  id: string;
  name: string;
  price: number;
  quantity: number;
  restaurantId: string;
  restaurantName: string;
  specialInstructions?: string;
  optionDelta?: number | null;
  selectedOptions?: OrderItemSelectedOptionDocument[] | null;
}

export interface OrderItemSelectedOptionDocument extends DocumentData {
  groupId: string;
  groupLabel?: string | null;
  optionId: string;
  optionLabel?: string | null;
  priceDelta?: number | null;
}

export interface OrderGroupSummaryDocument extends DocumentData {
  id: string;
  orderIds?: string[] | null;
  orderCount?: number | null;
  primaryOrderId?: string | null;
  pricing?: OrderPriceBreakdown | null;
  payment?: OrderPaymentSummary | null;
  restaurantIds?: string[] | null;
}

export interface OrderPriceBreakdown extends DocumentData {
  currency: CurrencyCode;
  subtotal: number;
  deliveryFee: number;
  serviceFee: number;
  tip: number;
  discount: number;
  total: number;
  /** Restaurant's own-price basis (Σ base price × qty). Absent on legacy orders. */
  restaurantBasis?: number;
  /** Platform service charge deducted from the basis (currently 0). Absent on legacy orders. */
  partnerServiceFee?: number;
  /** Food payout: basis − service charge. Legacy orders carry the commission-era value. */
  restaurantPayable?: number;
}

export interface OrderPaymentSummary extends DocumentData {
  method: PaymentMethod;
  status: PaymentStatus;
  reference?: string | null;
  processor?: string | null;
  accessCode?: string | null;
  authorizationUrl?: string | null;
  channel?: string | null;
  verifiedAt?: unknown | null;
  capturedAmount?: number;
  refundAmount?: number;
  lastEvent?: string | null;
  paidAt?: unknown | null;
  refundedAt?: unknown | null;
  /** The Paystack refund's progress (packages/domain/src/refundExecution.ts). */
  refundExecution?: { status?: string | null } | null;
}

export interface OrderAssignmentSummary extends DocumentData {
  dispatchId?: string | null;
  dispatchOwnerId?: string | null;
  courierId?: string | null;
  courierName?: string | null;
  courierLatitude?: number | null;
  courierLongitude?: number | null;
  courierPhone?: string | null;
  courierUpdatedAt?: string | null;
}

export interface OrderTimeline extends DocumentData {
  placedAt?: unknown;
  acceptedAt?: unknown;
  preparingAt?: unknown;
  readyAt?: unknown;
  pickedUpAt?: unknown;
  deliveredAt?: unknown;
  cancelledAt?: unknown;
}

export interface OrderDocument extends DocumentData {
  id?: string;
  customerId: string;
  restaurantId: string;
  restaurantName: string;
  items: OrderItemDocument[];
  status: OrderStatus;
  fulfillmentType: FulfillmentType;
  createdAt: unknown;
  updatedAt?: unknown;
  scheduledAt?: unknown | null;
  customerPhone?: string | null;
  deliveryAddress?: string | null;
  deliveryLocation?: AddressRecord | null;
  orderGroupId?: string | null;
  orderGroup?: OrderGroupSummaryDocument | null;
  groupOrders?: OrderDocument[] | null;
  pricing: OrderPriceBreakdown;
  payment: OrderPaymentSummary;
  assignment?: OrderAssignmentSummary | null;
  cancellation?: {
    actor?: string | null;
    refundRate?: number | null;
  } | null;
  timeline?: OrderTimeline;
  // Post-delivery confirmation (see domain/orderConfirmation.ts). Present only
  // for orders the RESTAURANT completed; `status` stays 'delivered' throughout.
  customerConfirmDueAt?: string | null;
  customerConfirmedAt?: string | null;
  customerConfirmationSource?: 'customer' | 'auto' | null;
  customerIssueReportedAt?: string | null;
  // Live-tracking extras from customerGetOrderDetail: the restaurant origin
  // pin, the server's prep-aware initial delivery ETA, and the average speed
  // the client uses to recompute the ETA live from each rider-position
  // broadcast.
  restaurantLatitude?: number | null;
  restaurantLongitude?: number | null;
  eta?: { minMinutes: number; maxMinutes: number } | null;
  averageSpeedKmh?: number | null;
  // Proof-of-delivery code from customerGetOrderDetail: a 4-digit string the
  // customer reads to the rider at handoff. Server-side it is exposed only to
  // the owner of a non-terminal delivery order, so it is null otherwise.
  deliveryCode?: string | null;
}
