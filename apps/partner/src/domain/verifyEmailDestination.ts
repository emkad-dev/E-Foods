import type { PartnerSuccessNoticeKey } from '../utils/successNotices';

/**
 * Where a partner goes once the 6-digit email code has been accepted.
 *
 * This used to be "always /(auth)/login", because verify-email.tsx signed the
 * new session out on its way there. It no longer does: confirming the code
 * leaves a real session behind and partner keeps it, so someone who has just
 * proved they own the address is not asked to prove it again. That is the whole
 * point of this module existing — the rule is small but it is the one piece of
 * the signup funnel we most need to be able to test without a device.
 *
 * Safe for partner and NOT for the other apps: partner's AuthContext runs with
 * `enforceSingleDevice: false` and takes no device claim, so interactive
 * sign-in does nothing this path skips. Customer and dispatch do claim a
 * session on sign-in; do not reuse this there.
 */
export type VerifyEmailDestination =
  /** A session survived the confirmation: go straight on, still signed in. */
  | { kind: 'continue'; path: string }
  /** No session to carry: the address is confirmed, but the flow ends at sign-in. */
  | { kind: 'sign-in'; notice: PartnerSuccessNoticeKey; redirectTo: string | null };

export const resolveVerifyEmailDestination = ({
  hasSession,
  redirectTo,
}: {
  hasSession: boolean;
  redirectTo?: string | null;
}): VerifyEmailDestination => {
  const target = redirectTo?.trim() ? redirectTo.trim() : null;

  if (!hasSession) {
    // Routing into the partner group with nothing behind it would only bounce
    // off that group's auth guard, so go to sign-in directly and carry the
    // confirmation so the screen does not look like a dead end.
    return { kind: 'sign-in', notice: 'email-confirmed', redirectTo: target };
  }

  // `(partner)/_layout` sends a signed-in partner with no restaurant to
  // `complete-restaurant-details` and one awaiting approval to
  // `application-under-review`, so the group root is the right target: the
  // wizard is what they actually see. A redirectTo the flow started with wins,
  // because it is where they were trying to get to in the first place.
  return { kind: 'continue', path: target ?? '/(partner)' };
};
