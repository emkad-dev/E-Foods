// Pricing v2 (embedded markup): all platform money math lives here.
// Customer-facing menu price = restaurant base price × (1 + markupRate) + markupFlat, per unit,
// rounded to the nearest ₦10 (see toDisplayPrice).
// The restaurant is settled at (1 − partnerServiceRate) of its own-price basis — the rate
// is currently 0, so the restaurant keeps 100% of what it prices and the embedded markup
// is the platform's entire take. There is no customer-visible service fee and no
// restaurant commission.
// Spec: docs/superpowers/specs/2026-07-17-pricing-v2-embedded-markup-design.md

import { parseNumber } from './rpc/coercion.ts';

export interface PricingConfig {
  markupRate: number;
  markupFlat: number;
  partnerServiceRate: number;
  /**
   * Menu category ids that carry the percentage markup but NOT the flat fee,
   * lower-cased. The ids are the closed set normalizePartnerMenuInput writes
   * (rice, swallow, soups, proteins, snacks, drinks).
   */
  flatExemptCategories: readonly string[];
}

export const DEFAULT_PRICING_CONFIG: PricingConfig = {
  markupRate: 0.2,
  markupFlat: 100,
  // 0 by decision: the restaurant keeps 100% of its own prices. The rate stays
  // in the math so a partner charge can be enabled from the DB row later.
  partnerServiceRate: 0,
  // Drinks only, by decision 2026-11-27. A drink is the one thing on a menu
  // whose shelf price every customer already knows, so the flat fee lands as
  // an obvious mark-up on it: ₦100 on a ₦333 Coke read as 50%, against 24% on
  // a main. The percentage markup still applies, so a drink earns ~20%.
  flatExemptCategories: ['drinks'],
};

export const PRICING_CURRENCY = 'NGN';

export const roundCurrency = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

// Bounds keep a mistyped admin value (e.g. markupRate 20 instead of 0.2) from
// silently multiplying every menu price; out-of-range configs fall back whole.
export const parsePricingConfig = (raw: unknown): PricingConfig => {
  if (!raw || typeof raw !== 'object') {
    return DEFAULT_PRICING_CONFIG;
  }

  const record = raw as Record<string, unknown>;
  // Read each field through parseNumber rather than `Number(...)`, and use NaN
  // as the miss sentinel so the existing Number.isFinite guard below rejects it.
  //
  // `Number(null)`, `Number('')`, `Number(false)` and `Number([])` are all 0 -
  // finite and in range - so a bare `Number(record.markupFlat)` reads an ABSENT
  // field as a deliberately-configured zero and calls the whole record valid,
  // which skips the DEFAULT_PRICING_CONFIG fallback entirely. A PlatformSettings
  // row of `{"markupRate":0.2,"markupFlat":null,"partnerServiceRate":0}` would
  // therefore drop the flat ₦100/unit platform markup on every order once the
  // cache TTL expired, and nothing would surface it: the menu and checkout agree
  // on the same wrong price, the restaurant is still settled in full, and
  // settlementBalanceResidual still returns 0.
  //
  // parseNumber accepts only a real finite number or a non-blank numeric string,
  // so nullish/empty/boolean/array fields miss and the defaults are used. A
  // genuine configured 0 still passes - partnerServiceRate is deliberately 0
  // today. The bug is *absent* being read as zero, not zero being wrong.
  //
  // dispatchWeights.ts solves the same hazard with a stricter `typeof === number`
  // test and explains why (a mistyped weight changes who gets paid). This file
  // keeps numeric-string tolerance because it already had it; the only behaviour
  // that changes here is that a missing field now falls back instead of reading 0.
  const markupRate = parseNumber(record.markupRate, Number.NaN);
  const markupFlat = parseNumber(record.markupFlat, Number.NaN);
  const partnerServiceRate = parseNumber(record.partnerServiceRate, Number.NaN);

  // Absent or malformed leaves the shipped default in place, so the live
  // PlatformSettings row (written before this field existed) needs no edit to
  // get the intended behaviour. Only a real array of strings overrides it --
  // a bare string would otherwise spread into characters and exempt nothing.
  const rawExempt = record.flatExemptCategories;
  const flatExemptCategories = Array.isArray(rawExempt) && rawExempt.every((entry) => typeof entry === 'string')
    ? (rawExempt as string[]).map((entry) => entry.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_PRICING_CONFIG.flatExemptCategories;

  const valid =
    Number.isFinite(markupRate) && markupRate >= 0 && markupRate <= 1 &&
    Number.isFinite(markupFlat) && markupFlat >= 0 && markupFlat <= 10000 &&
    Number.isFinite(partnerServiceRate) && partnerServiceRate >= 0 && partnerServiceRate <= 0.5;

  return valid ? { markupRate, markupFlat, partnerServiceRate, flatExemptCategories } : DEFAULT_PRICING_CONFIG;
};

/**
 * Customer prices land on whole tens of naira. Unrounded, the markup formula
 * put kobo on most menus (₦299.20, ₦500.08, ₦3,499.60 on the live catalogue,
 * 2026-11-22). Nearest ₦10 moves a price by at most ₦5 per unit, which the
 * ₦100 flat markup always covers, and the restaurant is settled on its own
 * base price either way. This is the ONLY place a customer price is made:
 * the catalogue and order placement both call it, so what a customer sees is
 * what they are charged.
 */
export const DISPLAY_PRICE_STEP = 10;

/**
 * `categoryId` is the item's menu category (see PricingConfig.flatExemptCategories).
 * It is OPTIONAL and omitting it keeps the flat fee: a call site that forgets
 * to pass it overcharges nobody and under-earns nothing, which is the safe
 * direction for a money path. Both real call sites — public-catalog (what the
 * customer is shown) and order placement (what the customer is charged) — pass
 * it, and they must agree or a customer sees one price and pays another.
 */
export const toDisplayPrice = (basePrice: number, config: PricingConfig, categoryId?: string | null) => {
  if (!Number.isFinite(basePrice) || basePrice <= 0) {
    return 0;
  }

  const category = typeof categoryId === 'string' ? categoryId.trim().toLowerCase() : '';
  const flat = category && config.flatExemptCategories.includes(category) ? 0 : config.markupFlat;

  const raw = roundCurrency(basePrice * (1 + config.markupRate) + flat);
  return Math.round(raw / DISPLAY_PRICE_STEP) * DISPLAY_PRICE_STEP;
};

export interface PricedOrderItem {
  basePrice: number;
  price: number;
  quantity: number;
}

export type PromoDiscountType = 'percent' | 'fixed' | 'free_delivery';
export type PromoFundingSource = 'platform' | 'restaurant';

// A discount already RESOLVED upstream (code exists, active, in-window, in
// scope, min-basket met — all in _shared/promoCodes.ts). Everything money —
// how large the discount actually is once clamped, and who absorbs it in the
// settlement split — is decided HERE, in pricing.ts, and nowhere else.
export interface ResolvedDiscount {
  fundingSource: PromoFundingSource;
  type: PromoDiscountType;
  value: number;
}

// The raw discount a code asks for, BEFORE any clamp. Kept separate from the
// clamps below so the intent is legible: percent → % of the marked-up subtotal;
// fixed → a flat naira amount; free_delivery → the delivery fee (or a capped
// portion of it when `value` is set).
const rawDiscountAmount = (discount: ResolvedDiscount, subtotal: number, deliveryFee: number) => {
  if (discount.type === 'percent') {
    return roundCurrency((subtotal * Math.max(discount.value, 0)) / 100);
  }
  if (discount.type === 'fixed') {
    return roundCurrency(Math.max(discount.value, 0));
  }
  // free_delivery: value 0/absent means "waive the whole fee"; a positive value
  // caps the waiver.
  return discount.value > 0 ? roundCurrency(Math.min(discount.value, deliveryFee)) : deliveryFee;
};

// Who delivers the order (see _shared/deliveryProvider.ts for how it is decided
// at checkout). Declared here rather than imported so pricing.ts stays free of
// any Supabase-client dependency.
//   'restaurant' - today's model, unchanged to the byte: the restaurant's
//                  subaccount receives restaurantPayable + the delivery fee.
//   'platform'   - a FEASTY rider delivers. The delivery fee stays in the
//                  platform balance (it funds the rider's pay) and the
//                  restaurant receives restaurantPayable only. The tip already
//                  stays with the platform in both modes and is paid to the
//                  rider by the payout ledger.
export type PricingDeliveryProvider = 'restaurant' | 'platform';

export const calculateOrderPricing = ({
  config,
  deliveryFee,
  deliveryProvider = 'restaurant',
  discount,
  items,
  tip,
}: {
  config: PricingConfig;
  deliveryFee: number;
  // Optional so every existing caller keeps its exact behaviour: absent ⇒
  // 'restaurant', and the output object carries no new keys at all.
  deliveryProvider?: PricingDeliveryProvider;
  // Optional so every existing caller (no promo) keeps its exact behaviour:
  // absent ⇒ discount 0 and the settlement is untouched.
  discount?: ResolvedDiscount | null;
  items: PricedOrderItem[];
  tip: number;
}) => {
  const platformDelivers = deliveryProvider === 'platform';
  const subtotal = roundCurrency(items.reduce((sum, item) => sum + item.price * item.quantity, 0));
  const restaurantBasis = roundCurrency(items.reduce((sum, item) => sum + item.basePrice * item.quantity, 0));
  const safeDeliveryFee = roundCurrency(Math.max(deliveryFee, 0));
  const safeTip = roundCurrency(Math.max(tip, 0));
  const totalMarkup = roundCurrency(Math.max(subtotal - restaurantBasis, 0));
  const partnerServiceFee = roundCurrency(restaurantBasis * config.partnerServiceRate);
  const restaurantPayableBase = roundCurrency(Math.max(restaurantBasis - partnerServiceFee, 0));
  const platformFeeBase = roundCurrency(totalMarkup + partnerServiceFee);

  // ── The discount amount, clamped in two stages ──────────────────────────
  //   1. base cap: a percent/fixed discount NEVER exceeds the subtotal; a
  //      free_delivery discount NEVER exceeds the delivery fee.
  //   2. funder-capacity cap: the funder never goes net-negative. A
  //      platform-funded discount is capped at the platform's take
  //      (markup + partner service fee); a restaurant-funded one at the
  //      restaurant's own payable (or, for free_delivery, at the delivery fee
  //      it nets). The customer-visible discount is the clamped figure, so a
  //      mis-sized code silently shrinks rather than paying money nobody has.
  let discountAmount = 0;
  const fundingSource: PromoFundingSource | null = discount ? discount.fundingSource : null;

  if (discount) {
    const raw = rawDiscountAmount(discount, subtotal, safeDeliveryFee);
    const baseCap = discount.type === 'free_delivery' ? safeDeliveryFee : subtotal;
    const afterBaseCap = Math.min(Math.max(raw, 0), baseCap);

    // Under platform delivery the restaurant never receives the delivery fee,
    // so a restaurant-funded free_delivery cannot come out of it: it comes out
    // of the restaurant's dish payable instead, capped there like any other
    // restaurant-funded discount (the base cap above still limits it to the fee).
    const funderCapacity =
      discount.fundingSource === 'platform'
        ? platformFeeBase
        : discount.type === 'free_delivery' && !platformDelivers
          ? safeDeliveryFee
          : restaurantPayableBase;

    discountAmount = roundCurrency(Math.max(Math.min(afterBaseCap, funderCapacity), 0));
  }

  // ── The settlement split by funding source ──────────────────────────────
  // The delivery fee the RESTAURANT's settlement includes: all of it under
  // restaurant delivery, none of it under platform delivery.
  const restaurantDeliveryShare = platformDelivers ? 0 : safeDeliveryFee;
  let platformFee = platformFeeBase;
  let restaurantPayable = restaurantPayableBase;
  let netSettlement = roundCurrency(restaurantPayableBase + restaurantDeliveryShare);
  let netDispatchFee = safeDeliveryFee;

  if (discount && discountAmount > 0 && fundingSource === 'platform') {
    // Platform absorbs it: the restaurant is paid in full, the discount comes
    // out of the platform's margin (floored at 0 by the capacity cap above).
    platformFee = roundCurrency(Math.max(platformFeeBase - discountAmount, 0));
  } else if (discount && discountAmount > 0 && fundingSource === 'restaurant') {
    if (discount.type === 'free_delivery' && !platformDelivers) {
      // Comes off the restaurant's dispatch fee; the dish payable is untouched.
      netDispatchFee = roundCurrency(Math.max(safeDeliveryFee - discountAmount, 0));
      netSettlement = roundCurrency(restaurantPayableBase + netDispatchFee);
    } else {
      // Comes off the restaurant's own dish revenue; the platform take is
      // untouched. Under platform delivery this is also where a
      // restaurant-funded free_delivery lands, so the rider is still paid the
      // full fee.
      restaurantPayable = roundCurrency(Math.max(restaurantPayableBase - discountAmount, 0));
      netSettlement = roundCurrency(restaurantPayable + restaurantDeliveryShare);
    }
  }

  // Only present under platform delivery, so a restaurant-delivered order's
  // pricing object is byte-for-byte what it was before platform delivery
  // existed (pinned by pricing.test.ts / riderPaySplit.test.ts).
  //   deliveryProvider    - the stamp dispatch and the earning trigger read.
  //   platformDeliveryFee - the delivery fee the platform balance retains.
  //   riderDeliveryPay    - what the delivering FEASTY rider is owed for the
  //                         trip (the full fee; promos never reduce it).
  const platformDeliveryFields: {
    deliveryProvider?: 'platform';
    platformDeliveryFee?: number;
    riderDeliveryPay?: number;
  } = platformDelivers
    ? {
        deliveryProvider: 'platform',
        platformDeliveryFee: safeDeliveryFee,
        riderDeliveryPay: safeDeliveryFee,
      }
    : {};

  // total = subtotal + delivery + tip − discount, floored at 0. The discount is
  // a NEW line — it never alters the markup formula.
  const total = roundCurrency(Math.max(subtotal + safeDeliveryFee + safeTip - discountAmount, 0));

  return {
    currency: PRICING_CURRENCY,
    deliveryFee: safeDeliveryFee,
    ...platformDeliveryFields,
    discount: discountAmount,
    discountFundingSource: discountAmount > 0 ? fundingSource : null,
    dispatchFee: safeDeliveryFee,
    netSettlement,
    partnerServiceFee,
    platformFee,
    restaurantBasis,
    restaurantPayable,
    serviceFee: 0,
    settlement: {
      basis: 'menu_base_prices',
      ...platformDeliveryFields,
      discount: discountAmount,
      discountFundingSource: discountAmount > 0 ? fundingSource : null,
      dispatchFee: netDispatchFee,
      markupFlat: config.markupFlat,
      markupRate: config.markupRate,
      netSettlement,
      partnerServiceFee,
      partnerServiceRate: config.partnerServiceRate,
      platformFee,
      restaurantBasis,
      restaurantPayable,
      totalMarkup,
    },
    subtotal,
    tip: safeTip,
    total,
  };
};

// The settlement balance identity every order must satisfy, to the kobo:
//     netSettlement + platformFee + platformDeliveryFee + tip === total
// Equivalently: (subtotal + deliveryFee + tip) − discount === the sum of what
// is paid out. Holds for a plain order (discount 0) and for BOTH funding
// sources, because the discount reduces `total` and the funder's own payout
// line by the identical clamped amount. platformDeliveryFee is absent (0) for
// restaurant delivery, where the fee is inside netSettlement instead. Returns
// the signed residual (0 when balanced) so tests can assert it directly.
export const settlementBalanceResidual = (pricing: {
  netSettlement: number;
  platformDeliveryFee?: number;
  platformFee: number;
  tip: number;
  total: number;
}) =>
  roundCurrency(
    pricing.netSettlement + pricing.platformFee + (pricing.platformDeliveryFee ?? 0) + pricing.tip - pricing.total
  );

// What the Paystack split must send for a single-store 'split' checkout: the
// restaurant subaccount receives netSettlement and the platform main balance
// keeps the rest (transaction_charge = total − netSettlement). Under platform
// delivery netSettlement no longer contains the delivery fee, so the fee lands
// in the platform balance through this same formula - no second code path.
// 'manual' settlement sends neither field (the platform receives everything).
export const buildPaystackSplitFields = (input: {
  pricing: { settlement?: unknown; total?: unknown };
  settlementMode: string;
  splitSubaccountCode: string | null;
}): { subaccount: string | null; transactionCharge: number | null } => {
  if (input.settlementMode !== 'split') {
    return { subaccount: null, transactionCharge: null };
  }
  const settlement = (input.pricing.settlement ?? {}) as Record<string, unknown>;
  return {
    subaccount: input.splitSubaccountCode,
    transactionCharge: roundCurrency(
      Math.max(parseNumber(input.pricing.total, 0) - parseNumber(settlement.netSettlement, 0), 0)
    ),
  };
};
