import { useCallback, useMemo, useState } from 'react';
import { useRouter } from 'expo-router';
import {
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BusyLabel, MIN_TAP_TARGET, radius, useNotice } from '@feasty/design-system';
import { toUserMessage } from '../../../../packages/observability/src/userMessage';
import PublishRejectionBanner from '../../src/components/PublishRejectionBanner';
import { Skeleton, SkeletonListRow, SkeletonScreen } from '../../src/components/Skeleton';
import { useAuth } from '../../src/contexts/AuthContext';
import { formatPartnerOrderStatusLabel } from '../../src/domain/orderActionOutcome';
import { describeRatingSummary, toRatingSummary } from '../../src/domain/restaurantRatings';
import { usePartnerOrders } from '../../src/hooks/usePartnerOrders';
import { partnerTheme } from '../../src/theme/palette';
import { SCREEN_TOP_INSET } from '../../src/theme/screenChrome';
import { getPartnerStatusColor } from '../../src/theme/statusColors';
import {
  buildPartnerStatusBreakdown,
  computePartnerKpis,
  formatDelta,
  formatOrderTime,
  RANGE_OPTIONS,
  sortOrdersByNewest,
  type RangeDays,
} from '../../src/utils/partnerAnalytics';
import { formatPartnerMoney } from '../../src/utils/partnerQueue';

const WIDE_BREAKPOINT = 1024;

function KpiCard({
  label,
  value,
  current,
  previous,
  note,
  noteColor,
  wide,
  onPress,
  accessibilityLabel,
  // 'words' is for a tile whose value is a SENTENCE rather than a figure -- an
  // unrated restaurant, a value that could not be loaded. At the 24pt figure
  // size those get ellipsized to nonsense in a ~160pt tile ("Not rated ye..."),
  // and they are not numbers, so they do not belong at the scale reserved for
  // one. Same card, same label, smaller and quieter type.
  valueVariant = 'figure',
}: {
  label: string;
  value: string;
  current?: number;
  previous?: number;
  note?: string;
  noteColor?: string;
  wide: boolean;
  onPress?: () => void;
  accessibilityLabel?: string;
  valueVariant?: 'figure' | 'words';
}) {
  const delta =
    !note && typeof current === 'number' && typeof previous === 'number' ? formatDelta(current, previous) : null;
  const deltaColor =
    delta?.direction === 'up'
      ? partnerTheme.success
      : delta?.direction === 'down'
        ? partnerTheme.dangerText
        : partnerTheme.textSoft;

  const body = (
    <>
      <Text style={styles.kpiLabel}>{label}</Text>
      <Text style={valueVariant === 'words' ? styles.kpiValueWords : styles.kpiValue} numberOfLines={valueVariant === 'words' ? 2 : 1}>
        {value}
      </Text>
      {note ? (
        <Text style={[styles.kpiDelta, { color: noteColor ?? partnerTheme.textSoft }]}>{note}</Text>
      ) : (
        <Text style={[styles.kpiDelta, { color: deltaColor }]}>
          {delta
            ? `${delta.direction === 'up' ? '▲ ' : delta.direction === 'down' ? '▼ ' : ''}${delta.label}`
            : 'Live count'}
        </Text>
      )}
    </>
  );

  // A tile that leads somewhere becomes the touchable itself rather than
  // growing a link inside it: the card is already 104pt tall, so the tap target
  // is the whole thing and there is no small control to size.
  if (onPress) {
    return (
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        style={[styles.kpiCard, wide ? styles.kpiCardWide : null]}
        activeOpacity={0.92}
        onPress={onPress}
      >
        {body}
      </TouchableOpacity>
    );
  }

  return <View style={[styles.kpiCard, wide ? styles.kpiCardWide : null]}>{body}</View>;
}

export default function PartnerHome() {
  const insets = useSafeAreaInsets();
  const { signOut, user } = useAuth();
  // Not reset on success: the auth redirect unmounts this screen.
  const [signingOut, setSigningOut] = useState(false);
  const router = useRouter();
  const { width } = useWindowDimensions();
  const isWide = Platform.OS === 'web' && width >= WIDE_BREAKPOINT;
  // Floating: Sign out sits at the top of a long scrolling dashboard, so an
  // inline notice would scroll out of sight. The offset clears the tab bar on
  // narrow layouts; the wide layout uses a sidebar and has none.
  const { notice, showNotice } = useNotice({
    placement: 'floating',
    offsetBottom: isWide ? insets.bottom + 16 : insets.bottom + 86,
  });
  const { completedToday, error, incomingOrders, loading, orders, preparingOrders, reload, restaurant } =
    usePartnerOrders();
  // Local, not the hook's own `refreshing` -- that flag also drives the Orders
  // screen's "Retry queue" button text, so this dashboard's pull spinner needs
  // its own state rather than reusing it.
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const handlePullRefresh = useCallback(async () => {
    setPullRefreshing(true);
    try {
      await reload();
    } finally {
      setPullRefreshing(false);
    }
  }, [reload]);
  // Read off the restaurant this screen already has. It briefly needed its own
  // fetch, because buildRestaurantResponse selected ratingAverage/ratingCount
  // and then dropped them before serialising; the builder emits them now, so
  // the tile costs no extra RPC invocation -- which matters, since invocations
  // are this project's actual backend cost driver, not payload size.
  const ratingSummary = useMemo(() => toRatingSummary(restaurant), [restaurant]);
  const ratingLoading = loading;
  const ratingError = error;
  const [rangeDays, setRangeDays] = useState<RangeDays>(30);

  const rawName =
    restaurant?.name?.trim() || user?.restaurantName?.trim() || user?.displayName?.trim() || user?.email?.split('@')[0]?.trim() || 'Partner';
  const greetingName = rawName.slice(0, 24);

  const kpis = useMemo(() => computePartnerKpis(orders, rangeDays), [orders, rangeDays]);
  const statusBreakdown = useMemo(() => buildPartnerStatusBreakdown(orders, rangeDays), [orders, rangeDays]);
  const breakdownTotal = useMemo(
    () => statusBreakdown.reduce((total, slice) => total + slice.count, 0),
    [statusBreakdown]
  );
  const recentOrders = useMemo(() => sortOrdersByNewest(orders).slice(0, 8), [orders]);

  const ratingCopy = describeRatingSummary(ratingSummary);
  /*
   * Four states, and three of them are words.
   *
   * The one thing this tile must never draw is a figure it has not earned. A
   * restaurant nobody has rated has NO rating -- "0.0" in the slot where a
   * score goes reads as the worst score on the scale, not as an absent one --
   * and a request still in flight or failed has established nothing either.
   *
   * The note carries the denominator in every rated case. "5.0" off one
   * delivery and "4.6" off two hundred are different claims, and a tile that
   * prints only the first number invites the partner to make the wrong one.
   */
  const ratingTile = ratingLoading
    ? { value: 'Loading...', note: 'Fetching your rating.', variant: 'words' as const, a11y: undefined }
    : ratingError
      ? {
          value: 'Unavailable',
          note: 'Could not load your rating.',
          variant: 'words' as const,
          a11y: 'Rating unavailable. Opens your ratings.',
        }
      : ratingCopy.state === 'rated'
        ? {
            value: ratingCopy.value,
            note: ratingCopy.detail,
            variant: 'figure' as const,
            // "4.6" under the word "Rating" is clear on screen and ambiguous
            // read aloud -- out of five, or out of ten?
            a11y: `Rating ${ratingCopy.headline}. ${ratingCopy.detail}. Opens your ratings.`,
          }
        : {
            value: ratingCopy.value,
            note: ratingCopy.detail,
            variant: 'words' as const,
            a11y: `${ratingCopy.headline}. Opens your ratings.`,
          };

  const handleSignOut = async () => {
    if (signingOut) {
      return;
    }

    setSigningOut(true);
    try {
      await signOut();
    } catch (nextError: any) {
      setSigningOut(false);
      // Was `Alert.alert`, i.e. nothing at all on partner.feasty.com.ng: the tap
      // left the partner signed in with no explanation. `signOut` writes to
      // AuthContext's `error`, which this dashboard never renders.
      showNotice({
        tone: 'error',
        title: 'Sign out failed',
        message: toUserMessage(nextError, 'Unable to sign out right now.'),
      });
    }
  };

  if (loading) {
    return (
      <SkeletonScreen>
        <Skeleton width="50%" height={22} />
        <Skeleton width="70%" height={13} style={{ marginBottom: 26, marginTop: 10 }} />
        <Skeleton height={92} radius={14} style={{ marginBottom: 20 }} />
        <SkeletonListRow />
        <SkeletonListRow />
        <SkeletonListRow />
      </SkeletonScreen>
    );
  }

  return (
    // Wrapped rather than used as the root because the floating notice
    // positions itself absolutely: inside a ScrollView that would anchor it to
    // the bottom of the CONTENT and let it scroll away.
    <View style={styles.screen}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingTop: (isWide ? 8 : insets.top) + SCREEN_TOP_INSET }]}
        refreshControl={
          <RefreshControl
            refreshing={pullRefreshing}
            onRefresh={handlePullRefresh}
            tintColor={partnerTheme.brandGreen}
            colors={[partnerTheme.brandGreen]}
          />
        }
      >
        <View style={styles.headerRow}>
          <View style={styles.greetingBlock}>
            <Text style={styles.greetingText} numberOfLines={1}>
              Hello, {greetingName}!
            </Text>
            {restaurant?.name ? (
              <Text style={styles.greetingMeta} numberOfLines={1}>
                {restaurant.name}
              </Text>
            ) : null}
          </View>
          {!isWide ? (
            <TouchableOpacity
              style={styles.signOutButton}
              onPress={handleSignOut}
              disabled={signingOut}
              accessibilityState={{ busy: signingOut, disabled: signingOut }}
            >
              <BusyLabel busy={signingOut} label="Sign out" busyLabel="Signing out..." textStyle={styles.signOutLink} />
            </TouchableOpacity>
          ) : null}
        </View>

        <View style={styles.rangeRow}>
          {RANGE_OPTIONS.map((option) => {
            const active = rangeDays === option.value;

            return (
              <TouchableOpacity
                key={option.value}
                style={[styles.rangeChip, active ? styles.rangeChipActive : null]}
                onPress={() => setRangeDays(option.value)}
              >
                <Text style={active ? styles.rangeChipActiveText : styles.rangeChipText}>{option.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {error ? <Text style={styles.errorText}>{error}</Text> : null}

        <PublishRejectionBanner
          restaurant={restaurant}
          isOwner={Boolean(user?.uid) && restaurant?.ownerId === user?.uid}
          onResubmitted={reload}
        />

        {!restaurant ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>No linked restaurant profile yet</Text>
            <Text style={styles.emptyCopy}>
              Head to the Store tab to create or link the restaurant record this account should manage.
            </Text>
          </View>
        ) : (
          <>
            <View style={styles.kpiGrid}>
              <KpiCard
                label={`Orders (${rangeDays}d)`}
                value={String(kpis.orders.current)}
                current={kpis.orders.current}
                previous={kpis.orders.previous}
                wide={isWide}
              />
              <KpiCard
                label={`Earnings (${rangeDays}d)`}
                value={formatPartnerMoney(kpis.earnings.current, { whole: true })}
                current={kpis.earnings.current}
                previous={kpis.earnings.previous}
                wide={isWide}
              />
              <KpiCard
                label="Avg order value"
                value={formatPartnerMoney(kpis.avgOrder.current, { whole: true })}
                current={kpis.avgOrder.current}
                previous={kpis.avgOrder.previous}
                wide={isWide}
              />
              <KpiCard label="Incoming" value={String(incomingOrders.length)} wide={isWide} />
              <KpiCard label="In kitchen" value={String(preparingOrders.length)} wide={isWide} />
              <KpiCard label="Delivered today" value={String(completedToday)} wide={isWide} />
              {/* The only tile that leads somewhere: a score with no way to
                  read the comments behind it is a number the partner can do
                  nothing about. */}
              <KpiCard
                label="Rating"
                value={ratingTile.value}
                note={ratingTile.note}
                valueVariant={ratingTile.variant}
                accessibilityLabel={ratingTile.a11y}
                onPress={() => router.push('/(partner)/ratings' as never)}
                wide={isWide}
              />
            </View>

            <View style={[styles.splitRow, isWide ? styles.splitRowWide : null]}>
              <View style={[styles.card, isWide ? styles.splitCardNarrow : null]}>
                <Text style={styles.cardTitle}>Orders by status ({rangeDays}d)</Text>
                {breakdownTotal === 0 ? (
                  <View style={styles.emptyInline}>
                    <Text style={styles.emptyCopy}>No orders in this window yet.</Text>
                  </View>
                ) : (
                  <>
                    <View style={styles.breakdownBar}>
                      {statusBreakdown.map((slice) => (
                        <View
                          key={slice.status}
                          style={{
                            backgroundColor: slice.color,
                            flex: slice.count,
                          }}
                        />
                      ))}
                    </View>
                    {statusBreakdown.map((slice) => (
                      <View key={slice.status} style={styles.legendRow}>
                        <View style={styles.legendLeft}>
                          <View style={[styles.legendDot, { backgroundColor: slice.color }]} />
                          <Text style={styles.legendLabel}>{slice.label}</Text>
                        </View>
                        <Text style={styles.legendValue}>
                          {slice.count} · {Math.round((slice.count / breakdownTotal) * 100)}%
                        </Text>
                      </View>
                    ))}
                  </>
                )}
              </View>

              <View style={[styles.card, isWide ? styles.splitCardWide : null]}>
                <View style={styles.cardTitleRow}>
                  <Text style={styles.cardTitle}>Orders history</Text>
                  <TouchableOpacity style={styles.moreLinkButton} onPress={() => router.push('/(partner)/orders')}>
                    <Text style={styles.moreLink}>more →</Text>
                  </TouchableOpacity>
                </View>
                {recentOrders.length === 0 ? (
                  <View style={styles.emptyInline}>
                    <Text style={styles.emptyCopy}>New orders for this restaurant will show up here automatically.</Text>
                  </View>
                ) : (
                  recentOrders.map((order) => {
                    // Fill only — it tints the pill. The label below is `text`, not
                    // this colour: as text it would sit on a 12.5% wash of itself,
                    // where six of the seven status branches fail AA. See the note
                    // on `getPartnerStatusColor`.
                    const statusFill = getPartnerStatusColor(order.status);

                    return (
                      <TouchableOpacity
                        key={order.id}
                        style={styles.orderRow}
                        activeOpacity={0.92}
                        onPress={() => router.push(`/(partner)/order/${order.id}`)}
                      >
                        <View style={styles.orderMeta}>
                          <Text style={styles.orderTitle}>#{order.id.slice(-6).toUpperCase()}</Text>
                          <Text style={styles.orderSub}>{formatOrderTime(order.createdAt)}</Text>
                        </View>
                        <View style={[styles.statusPill, { backgroundColor: `${statusFill}20` }]}>
                          <Text style={styles.statusText}>{formatPartnerOrderStatusLabel(order.status, order.fulfillmentType)}</Text>
                        </View>
                        <Text style={styles.orderAmount}>
                          {formatPartnerMoney(order.pricing?.total ?? (order as { total?: number }).total ?? 0)}
                        </Text>
                      </TouchableOpacity>
                    );
                  })
                )}
              </View>
            </View>
          </>
        )}
      </ScrollView>
      {notice}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    backgroundColor: partnerTheme.background,
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  content: {
    alignSelf: 'center',
    maxWidth: 1100,
    paddingBottom: 30,
    paddingHorizontal: 18,
    width: '100%',
  },
  headerRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  greetingBlock: {
    flex: 1,
    paddingRight: 12,
  },
  greetingText: {
    color: partnerTheme.text,
    fontSize: 24,
    fontWeight: '800',
  },
  greetingMeta: {
    color: partnerTheme.textMuted,
    fontSize: 14,
    marginTop: 2,
  },
  // The only way out of the app on a phone, and it had no style at all: the
  // touchable was exactly as tall as the words inside it, 13pt/700 with no
  // padding, so 18pt of line box was the whole target. The greeting block
  // beside it already stands 56pt tall (24pt name + 14pt store line), so the
  // floor costs nothing here — the row does not move.
  signOutButton: {
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET,
  },
  signOutLink: {
    color: partnerTheme.dangerText,
    fontSize: 13,
    fontWeight: '700',
  },
  rangeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 14,
  },
  rangeChip: {
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET,
    backgroundColor: partnerTheme.surface,
    borderColor: partnerTheme.border,
    borderRadius: radius.pill,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  rangeChipActive: {
    backgroundColor: partnerTheme.accent,
    borderColor: partnerTheme.accent,
  },
  rangeChipText: {
    color: partnerTheme.textMuted,
    fontSize: 13,
    fontWeight: '700',
  },
  rangeChipActiveText: {
    color: partnerTheme.textOnBrand,
    fontSize: 13,
    fontWeight: '700',
  },
  errorText: {
    color: partnerTheme.dangerText,
    fontSize: 13,
    marginTop: 12,
  },
  kpiGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    marginTop: 16,
  },
  kpiCard: {
    backgroundColor: partnerTheme.surface,
    borderColor: partnerTheme.border,
    borderRadius: radius.xl,
    borderWidth: 1,
    minHeight: 104,
    padding: 16,
    width: '47.5%',
  },
  kpiCardWide: {
    flex: 1,
    minWidth: 160,
    width: 'auto',
  },
  kpiLabel: {
    color: partnerTheme.textMuted,
    fontSize: 13,
    fontWeight: '600',
  },
  kpiValue: {
    color: partnerTheme.text,
    fontSize: 24,
    fontWeight: '800',
    marginTop: 6,
  },
  // The sentence form of kpiValue -- see the `valueVariant` note on KpiCard.
  // 15pt so "Not rated yet" fits a two-up tile at phone width instead of being
  // truncated into a different word.
  kpiValueWords: {
    color: partnerTheme.textSoft,
    fontSize: 15,
    fontWeight: '800',
    lineHeight: 20,
    marginTop: 6,
  },
  kpiDelta: {
    fontSize: 11,
    fontWeight: '700',
    marginTop: 6,
  },
  splitRow: {
    gap: 14,
    marginTop: 16,
  },
  splitRowWide: {
    alignItems: 'flex-start',
    flexDirection: 'row',
  },
  splitCardNarrow: {
    flex: 1,
  },
  splitCardWide: {
    flex: 1.6,
  },
  card: {
    backgroundColor: partnerTheme.surface,
    borderColor: partnerTheme.border,
    borderRadius: radius.xl,
    borderWidth: 1,
    padding: 18,
  },
  cardTitle: {
    color: partnerTheme.text,
    fontSize: 16,
    fontWeight: '800',
  },
  cardTitleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  // "more →" is the link off the dashboard into the orders list, and like the
  // sign-out above it was an unstyled touchable: 13pt/700 with no padding is an
  // 18pt box. It sits opposite a 16pt card title in a centred row, so simply
  // growing it would have pushed every card header from 22pt to 44pt and opened
  // a gap under each title. The box grows and an equal negative margin gives the
  // height back to the row, so the card chrome is unchanged. The extra 11pt top
  // and bottom lands in the card's own 18pt padding and in the 12pt gap above
  // the first order row — no other control to collide with. hitSlop would have
  // been the obvious alternative and is not one: RNW 0.21 reads it only from the
  // legacy Touchable mixin, so it is inert on the web build partner ships.
  moreLinkButton: {
    justifyContent: 'center',
    marginVertical: -(MIN_TAP_TARGET - 22) / 2,
    minHeight: MIN_TAP_TARGET,
  },
  moreLink: {
    color: partnerTheme.accentStrong,
    fontSize: 13,
    fontWeight: '700',
  },
  breakdownBar: {
    borderRadius: radius.pill,
    flexDirection: 'row',
    height: 14,
    marginTop: 14,
    overflow: 'hidden',
  },
  legendRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 12,
  },
  legendLeft: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
  },
  legendDot: {
    borderRadius: radius.pill,
    height: 10,
    width: 10,
  },
  legendLabel: {
    color: partnerTheme.text,
    fontSize: 13,
    fontWeight: '600',
  },
  legendValue: {
    color: partnerTheme.textMuted,
    fontSize: 13,
    fontWeight: '700',
  },
  orderRow: {
    alignItems: 'center',
    borderColor: partnerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 10,
    marginTop: 12,
    padding: 12,
  },
  orderMeta: {
    flex: 1,
  },
  orderTitle: {
    color: partnerTheme.text,
    fontSize: 14,
    fontWeight: '800',
  },
  orderSub: {
    color: partnerTheme.textMuted,
    fontSize: 12,
    marginTop: 2,
  },
  statusPill: {
    borderRadius: radius.lg,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  statusText: {
    color: partnerTheme.text,
    fontSize: 11,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  orderAmount: {
    color: partnerTheme.accentStrong,
    fontSize: 14,
    fontWeight: '800',
  },
  emptyCard: {
    backgroundColor: partnerTheme.surface,
    borderRadius: radius.xl,
    marginTop: 14,
    padding: 18,
  },
  emptyInline: {
    marginTop: 12,
  },
  emptyTitle: {
    color: partnerTheme.text,
    fontSize: 17,
    fontWeight: '800',
  },
  emptyCopy: {
    color: partnerTheme.textMuted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 8,
  },
});
