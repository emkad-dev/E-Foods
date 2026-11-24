// "FEASTY sent your store back": shown while an admin has declined to publish
// this restaurant with a reason (RestaurantDocument.publishRejection). It says
// what to fix and carries the one way back into the review queue, Send for
// review, which only the owner can use (the server refuses anyone else).
//
// Everything is in-app: React Native's Alert is an empty function on the web
// build (partner.feasty.com.ng), so a failure here renders inline instead.
import { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { BusyLabel, MIN_TAP_TARGET, radius } from '@feasty/design-system';
import { toUserMessage } from '../../../../packages/observability/src/userMessage';
import { isSentBackToRestaurant } from '../../../../packages/domain/src/publishRejection';
import type { RestaurantDocument } from '../domain/entities';
import { resubmitRestaurantForReview } from '../services/partnerRestaurantActions';
import { partnerTheme } from '../theme/palette';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

/** "22 Nov" in Lagos time, shifted by hand: Hermes does not reliably honour Intl timeZone. */
const formatSentBackDate = (iso: string) => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return null;
  }
  const lagos = new Date(ms + LAGOS_OFFSET_MS);
  return `${lagos.getUTCDate()} ${MONTHS[lagos.getUTCMonth()]}`;
};

/**
 * Which half of the notice this instance is.
 *
 * Store details carries both: the reason at the top of the screen, where it is
 * read, and the button in the Visibility card, where the partner goes looking
 * for the control that used to publish the store. One button per screen, so
 * the two halves do not disagree about whether it has been sent.
 */
export type PublishRejectionBannerMode = 'notice' | 'reason-only' | 'action';

type Props = {
  restaurant: RestaurantDocument | null | undefined;
  /** Staff see the reason too, but only the owner can send the store for review. */
  isOwner: boolean;
  mode?: PublishRejectionBannerMode;
  /** Refetch whatever this screen reads its restaurant from. */
  onResubmitted?: () => unknown;
};

export default function PublishRejectionBanner({
  restaurant,
  isOwner,
  mode = 'notice',
  onResubmitted,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The rejection this device just answered. Until the refetch lands the
  // restaurant still carries it, so this is what keeps the confirmation on
  // screen instead of flashing the banner back; a NEWER rejection (a different
  // rejectedAt) still shows.
  const [answeredRejectedAt, setAnsweredRejectedAt] = useState<string | null>(null);

  const rejection = restaurant && isSentBackToRestaurant(restaurant) ? restaurant.publishRejection ?? null : null;
  const showsButton = isOwner && mode !== 'reason-only';

  if (answeredRejectedAt && (!rejection || rejection.rejectedAt === answeredRejectedAt)) {
    return (
      <View style={mode === 'action' ? styles.sentPlain : [styles.card, styles.cardSent]} accessibilityLiveRegion="polite">
        <Text style={styles.sentTitle}>Sent for review</Text>
        <Text style={styles.sentCopy}>Thanks. FEASTY will check your store again and let you know.</Text>
      </View>
    );
  }

  if (!restaurant || !rejection) {
    return null;
  }

  const sentBackOn = formatSentBackDate(rejection.rejectedAt);

  const handleSend = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await resubmitRestaurantForReview(restaurant.id);
      setAnsweredRejectedAt(rejection.rejectedAt);
      await onResubmitted?.();
    } catch (nextError) {
      setError(toUserMessage(nextError, 'Could not send your store for review. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const action = showsButton ? (
    <>
      {error ? (
        <Text style={styles.error} role="alert" accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
      <TouchableOpacity
        style={[styles.button, busy ? styles.buttonBusy : null]}
        onPress={handleSend}
        disabled={busy}
        accessibilityRole="button"
        accessibilityState={{ busy, disabled: busy }}
      >
        <BusyLabel busy={busy} label="Send for review" busyLabel="Sending..." textStyle={styles.buttonText} />
      </TouchableOpacity>
    </>
  ) : null;

  // Inside the Visibility card: the button and nothing else, because the reason
  // is already at the top of the same screen.
  if (mode === 'action') {
    return isOwner ? (
      <View style={styles.actionBlock}>
        <Text style={styles.actionCopy}>
          FEASTY sent your store back for changes. Fix them on this screen, save, then send it for review.
        </Text>
        {action}
      </View>
    ) : null;
  }

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Your store needs changes before it goes live</Text>
      <Text style={styles.meta}>
        {sentBackOn ? `FEASTY sent it back on ${sentBackOn}. ` : 'FEASTY sent it back. '}Here is what to fix:
      </Text>
      <Text style={styles.reason}>{rejection.reason}</Text>
      {isOwner ? (
        <>
          <Text style={styles.copy}>
            {mode === 'reason-only'
              ? 'Fix this on this screen, save, then tap Send for review under Visibility below.'
              : 'Fix this in the app, then tap Send for review.'}
          </Text>
          {action}
        </>
      ) : (
        <Text style={styles.copy}>Ask the store owner to fix this and send it for review.</Text>
      )}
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
  cardSent: {
    backgroundColor: partnerTheme.successSoft,
    borderColor: partnerTheme.success,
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
  actionBlock: {
    marginTop: 12,
  },
  actionCopy: {
    color: partnerTheme.warningText,
    fontSize: 14,
    fontWeight: '700',
    lineHeight: 20,
  },
  sentPlain: {
    marginTop: 12,
  },
  sentTitle: {
    color: partnerTheme.text,
    fontSize: 16,
    fontWeight: '800',
  },
  sentCopy: {
    color: partnerTheme.textMuted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 6,
  },
});
