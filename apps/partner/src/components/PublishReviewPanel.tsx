// Where this store stands with FEASTY, and the one action that moves it.
//
// A partner cannot publish their own store (resolvePublishedFlag in
// _shared/domains/partner.ts refuses it), so a hidden store is always waiting
// on one of two people: the OWNER, when FEASTY sent it back with something to
// fix, or FEASTY, once the owner has asked for a review. This panel says which,
// and carries "Ask FEASTY to publish" in both the sent-back case and the plain
// hidden case -- gating the ask on a rejection left a brand-new partner with no
// way to request a first review at all.
//
// Everything is in-app: React Native's Alert is an empty function on the web
// build (partner.feasty.com.ng), so a failure here renders inline instead.
import { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { BusyLabel, MIN_TAP_TARGET, radius } from '@feasty/design-system';
import { toUserMessage } from '../../../../packages/observability/src/userMessage';
import {
  isAwaitingPublishReview,
  isSentBackToRestaurant,
} from '../../../../packages/domain/src/publishRejection';
import type { RestaurantDocument } from '../domain/entities';
import { requestStorePublish } from '../services/partnerRestaurantActions';
import { partnerTheme } from '../theme/palette';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

/**
 * "22 Nov, 14:05" in Lagos time, shifted by hand: Hermes does not reliably
 * honour Intl's timeZone, and the restaurants' own clock is the only one worth
 * showing them.
 */
const formatLagosDateTime = (iso: string) => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return null;
  }
  const lagos = new Date(ms + LAGOS_OFFSET_MS);
  const minutes = String(lagos.getUTCMinutes()).padStart(2, '0');
  return `${lagos.getUTCDate()} ${MONTHS[lagos.getUTCMonth()]}, ${lagos.getUTCHours()}:${minutes}`;
};

/**
 * Which part of the story this instance tells.
 *
 * Store details carries two: the reason at the top of the screen, where it is
 * read, and the action in the Visibility card, where the partner goes looking
 * for the control that used to publish the store. One button per screen, so the
 * two cannot disagree about whether it has been sent.
 */
export type PublishReviewPanelMode = 'notice' | 'reason-only' | 'action';

type Props = {
  restaurant: RestaurantDocument | null | undefined;
  /** Staff see where the store stands; only the owner can ask for a review. */
  isOwner: boolean;
  mode?: PublishReviewPanelMode;
  /** Refetch whatever this screen reads its restaurant from. */
  onChanged?: () => unknown;
};

export default function PublishReviewPanel({ restaurant, isOwner, mode = 'notice', onChanged }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The request this device just made. Until the refetch lands the restaurant
  // still reads as "never asked", so this is what keeps the confirmation on
  // screen instead of flashing the button back.
  const [askedAt, setAskedAt] = useState<string | null>(null);

  if (!restaurant || restaurant.isPublished === true) {
    return null;
  }

  const rejection = isSentBackToRestaurant(restaurant) ? restaurant.publishRejection ?? null : null;
  const waitingSince = askedAt ?? (isAwaitingPublishReview(restaurant) ? restaurant.publishRequestedAt ?? null : null);
  // A rejection that arrived after this device asked is new news: the owner has
  // something to do again, so it outranks the local confirmation.
  const showsWaiting = Boolean(waitingSince) && !rejection;

  if (mode === 'reason-only') {
    if (!rejection) {
      return null;
    }

    const sentBackOn = formatLagosDateTime(rejection.rejectedAt);

    return (
      <View style={styles.card}>
        <Text style={styles.title}>Your store needs changes before it goes live</Text>
        <Text style={styles.meta}>
          {sentBackOn ? `FEASTY sent it back on ${sentBackOn}. ` : 'FEASTY sent it back. '}Here is what to fix:
        </Text>
        <Text style={styles.reason}>{rejection.reason}</Text>
        <Text style={styles.copy}>
          {isOwner
            ? 'Fix this on this screen, save, then use Ask FEASTY to publish under Visibility below.'
            : 'Ask the store owner to fix this and request a review.'}
        </Text>
      </View>
    );
  }

  const handleAsk = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await requestStorePublish(restaurant.id);
      setAskedAt(result.resubmittedAt);
      await onChanged?.();
    } catch (nextError) {
      // Names the action the way its own button does, so a failure reads as
      // that tap not working rather than as some other thing going wrong.
      setError(toUserMessage(nextError, 'Could not ask FEASTY to publish your store. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const plain = mode === 'action';

  if (showsWaiting) {
    const sentOn = waitingSince ? formatLagosDateTime(waitingSince) : null;

    return (
      <View style={plain ? styles.plainBlock : [styles.card, styles.cardWaiting]} accessibilityLiveRegion="polite">
        <Text style={styles.waitingTitle}>Waiting for FEASTY to review</Text>
        <Text style={styles.waitingCopy}>
          {sentOn ? `Sent ${sentOn}. ` : ''}We will publish your store or tell you what to fix.
        </Text>
      </View>
    );
  }

  const action = isOwner ? (
    <>
      {error ? (
        <Text style={styles.error} role="alert" accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
      <TouchableOpacity
        style={[styles.button, busy ? styles.buttonBusy : null]}
        onPress={handleAsk}
        disabled={busy}
        accessibilityRole="button"
        accessibilityState={{ busy, disabled: busy }}
      >
        <BusyLabel busy={busy} label="Ask FEASTY to publish" busyLabel="Sending..." textStyle={styles.buttonText} />
      </TouchableOpacity>
    </>
  ) : null;

  if (rejection) {
    const sentBackOn = formatLagosDateTime(rejection.rejectedAt);

    return (
      <View style={plain ? styles.plainBlock : styles.card}>
        {plain ? null : <Text style={styles.title}>Your store needs changes before it goes live</Text>}
        <Text style={plain ? styles.actionCopy : styles.meta}>
          {plain
            ? 'FEASTY sent your store back for changes. Fix them on this screen, save, then ask again.'
            : `${sentBackOn ? `FEASTY sent it back on ${sentBackOn}. ` : 'FEASTY sent it back. '}Here is what to fix:`}
        </Text>
        {plain ? null : <Text style={styles.reason}>{rejection.reason}</Text>}
        {isOwner ? action : <Text style={styles.copy}>Ask the store owner to fix this and request a review.</Text>}
      </View>
    );
  }

  return (
    <View style={plain ? styles.plainBlock : [styles.card, styles.cardHidden]}>
      {plain ? null : <Text style={styles.hiddenTitle}>Your store is not visible to customers</Text>}
      <Text style={plain ? styles.actionCopy : styles.hiddenCopy}>
        {isOwner
          ? 'FEASTY publishes your store after a quick review. Ask whenever you are ready.'
          : 'FEASTY publishes a store after a review. The store owner can ask for one.'}
      </Text>
      {action}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: partnerTheme.warningSoft,
    borderColor: partnerTheme.warning,
    borderRadius: radius.xl,
    borderWidth: 1,
    marginTop: 14,
    padding: 18,
  },
  cardHidden: {
    backgroundColor: partnerTheme.surfaceMuted,
    borderColor: partnerTheme.border,
  },
  cardWaiting: {
    backgroundColor: partnerTheme.successSoft,
    borderColor: partnerTheme.success,
  },
  // Inside an existing card (the Visibility card on Store details), where a
  // second bordered box would read as a card in a card.
  plainBlock: {
    marginTop: 12,
  },
  title: {
    color: partnerTheme.warningText,
    fontSize: 17,
    fontWeight: '800',
  },
  meta: {
    color: partnerTheme.warningText,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 8,
  },
  reason: {
    color: partnerTheme.text,
    fontSize: 15,
    fontWeight: '700',
    lineHeight: 22,
    marginTop: 8,
  },
  copy: {
    color: partnerTheme.warningText,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 10,
  },
  actionCopy: {
    color: partnerTheme.textMuted,
    fontSize: 14,
    lineHeight: 20,
  },
  hiddenTitle: {
    color: partnerTheme.text,
    fontSize: 16,
    fontWeight: '800',
  },
  hiddenCopy: {
    color: partnerTheme.textMuted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 6,
  },
  error: {
    color: partnerTheme.dangerText,
    fontSize: 14,
    fontWeight: '700',
    lineHeight: 20,
    marginTop: 10,
  },
  button: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: partnerTheme.accent,
    borderRadius: radius.lg,
    justifyContent: 'center',
    marginTop: 14,
    minHeight: MIN_TAP_TARGET,
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  buttonBusy: {
    opacity: 0.6,
  },
  buttonText: {
    color: partnerTheme.textOnBrand,
    fontSize: 15,
    fontWeight: '800',
  },
  waitingTitle: {
    color: partnerTheme.text,
    fontSize: 16,
    fontWeight: '800',
  },
  waitingCopy: {
    color: partnerTheme.textMuted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 6,
  },
});
