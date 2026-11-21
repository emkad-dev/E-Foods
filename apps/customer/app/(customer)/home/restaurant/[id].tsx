import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import Animated, { FadeIn, FadeInDown, useAnimatedStyle, withSpring } from 'react-native-reanimated';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { FontAwesome } from '@expo/vector-icons';
import { MIN_TAP_TARGET, elevation, radius, useNotice } from '@feasty/design-system';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  getMenuItemBackAt,
  getMenuItemBackAtLabel,
  isMenuItemSoldOut,
  sortSoldOutLast,
} from '../../../../../../packages/domain/src/menuItemAvailability';
import { RESTAURANTS_REALTIME_TOPIC, subscribeToRealtimeChanges } from '../../../../../../packages/auth/src';
import type { RealtimeResourceSubscribe } from '../../../../../../packages/runtime/src';
import { useRealtimeResource } from '../../../../../../packages/runtime/src';
import { useAppStateVisibility } from '../../../../../../packages/runtime/src/useAppStateVisibility';
import ImagePlaceholder from '../../../../src/components/ImagePlaceholder';
import RemoteImage from '../../../../src/components/RemoteImage';
import RestaurantFavoriteButton from '../../../../src/components/RestaurantFavoriteButton';
import RestaurantLogoBadge from '../../../../src/components/RestaurantLogoBadge';
import RestaurantRating from '../../../../src/components/RestaurantRating';
import ScreenColumn, { screenColumn } from '../../../../src/components/ScreenColumn';
import { SkeletonDetail, SkeletonScreen } from '../../../../src/components/Skeleton';
import { useCart } from '../../../../src/contexts/CartContext';
import { useCoverage } from '../../../../src/contexts/CoverageContext';
import {
  resolveDeliveryFeeAmount,
  resolveSelectedCategory,
} from '../../../../src/domain/restaurantMenuView';
import { customerTheme } from '../../../../src/theme/palette';
import { formatDeliveryEta, formatMoney } from '../../../../src/utils/formatting';
import { getRestaurantDetail } from '../../../../src/services/publicRestaurantReadModel';
import { supabase } from '../../../../src/services/supabase/config';
import {
  COVERAGE_COMING_SOON_COPY,
  COVERAGE_COMING_SOON_TITLE,
} from '../../../../src/utils/coverageMessaging';
import {
  type DiscoveryRestaurant,
  getRestaurantAvailability,
  getRestaurantAvailabilityBadge,
  getRestaurantOperatingHoursLabel,
  isRestaurantVisibleToCustomers,
} from '../../../../src/utils/restaurantAvailability';

type MenuItem = {
  categoryId?: string;
  categoryLabel?: string;
  id: string;
  name: string;
  description?: string;
  price: number;
  image?: string;
  isAvailable?: boolean;
  unavailableUntil?: string | null;
};

type MenuCategory = {
  category: string;
  items: MenuItem[];
};

const formatPlainNumber = (value: number | null | undefined) =>
  value === null || value === undefined ? 'Not set' : Math.round(value).toLocaleString('en-US');

export default function RestaurantDetail() {
  const { id, highlight } = useLocalSearchParams<{ id: string; highlight?: string }>();
  const highlightId = typeof highlight === 'string' && highlight ? highlight : null;
  const [restaurant, setRestaurant] = useState<DiscoveryRestaurant | null>(null);
  const [menu, setMenu] = useState<MenuCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const { addItem, deliveryLocation, items } = useCart();
  const { isCovered } = useCoverage();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const totalItemsInCart = items.reduce((sum, item) => sum + item.quantity, 0);
  // Floating rather than inline: Add lives on an arbitrary row of a long menu,
  // so an inline notice would land wherever that row happens to be. See the
  // PLACEMENT note in `Notice.tsx`. The offset clears the floating tab bar, and
  // the cart button on top of it once there is something in the cart — a notice
  // hidden behind chrome would be the same silence this replaces.
  const { notice, showNotice } = useNotice({
    placement: 'floating',
    offsetBottom: insets.bottom + 92 + (totalItemsInCart > 0 ? 76 : 0),
  });

  const [cartButtonScale, setCartButtonScale] = useState(1);
  const cartButtonStyle = useAnimatedStyle(() => ({
    transform: [{ scale: withSpring(cartButtonScale) }],
  }));

  const hasValidId = Boolean(id && typeof id === 'string');
  const isVisible = useAppStateVisibility();
  const activeRef = useRef(false);

  useEffect(() => {
    if (!hasValidId) {
      setLoading(false);
      return;
    }

    activeRef.current = true;

    return () => {
      activeRef.current = false;
    };
  }, [hasValidId, id]);

  const loadRestaurant = useCallback(async () => {
    if (!id || typeof id !== 'string') {
      return;
    }

    try {
      const { restaurant: nextRestaurant } = await getRestaurantDetail(id);

      if (!activeRef.current) {
        return;
      }

      if (!nextRestaurant || !isRestaurantVisibleToCustomers(nextRestaurant as DiscoveryRestaurant)) {
        setRestaurant(null);
        setMenu([]);
        return;
      }

      // Sold-out meals stay on the menu, greyed and after the available ones
      // in their category, so a customer can see the dish exists and when it
      // is back rather than wondering where it went. They cannot be added; the
      // server refuses them at checkout regardless (isMenuItemAvailable).
      const nextMenu = (((nextRestaurant.menu as MenuCategory[] | undefined) ?? []).map((category) => ({
        category: category.category,
        items: sortSoldOutLast(category.items ?? []),
      })));

      const filteredMenu = nextMenu.filter((category) => category.items.length > 0);

      // When arriving from a meal search, open the category that holds the
      // matched item so the highlighted card is on screen immediately.
      const highlightedCategory = highlightId
        ? filteredMenu.find((category) => category.items.some((item) => item.id === highlightId))?.category ?? null
        : null;

      setRestaurant(nextRestaurant as DiscoveryRestaurant);
      setMenu(filteredMenu);
      // Re-validated against the menu that just arrived, not merely defaulted:
      // a partner renaming or emptying the open category used to leave a stale
      // selection that filtered the menu down to nothing.
      setSelectedCategory((current) =>
        resolveSelectedCategory(current, filteredMenu, highlightedCategory)
      );
    } catch (error) {
      console.error('Error fetching restaurant:', error);
      // Was Alert.alert, i.e. nothing at all on app.feasty.com.ng. This screen
      // reloads itself from Realtime, so the failure that matters is a REFETCH
      // failing while a restaurant is already on screen: the customer keeps
      // reading stale prices and an out-of-date menu with no hint anything is
      // wrong. Sticky, because there is no other signal and a glance would miss it.
      showNotice({
        tone: 'error',
        title: 'Could not refresh this restaurant',
        message: 'You may be seeing out-of-date prices or items. Check your connection and pull to refresh.',
        durationMs: null,
      });
    } finally {
      if (activeRef.current) {
        setLoading(false);
      }
    }
  }, [id, highlightId, showNotice]);

  const subscribeToRestaurant = useCallback<RealtimeResourceSubscribe>(
    (onChanged, onStatusChange) =>
      subscribeToRealtimeChanges(
        supabase,
        [RESTAURANTS_REALTIME_TOPIC],
        (payload) => {
          // The topic is global; skip refetches for other restaurants when tagged.
          const changedRestaurantId = typeof payload.restaurantId === 'string' ? payload.restaurantId : null;
          if (changedRestaurantId && id && changedRestaurantId !== id) {
            return;
          }

          onChanged();
        },
        onStatusChange
      ),
    [id]
  );

  // Realtime is the transport; the fallback poll only fires while the
  // channel is not confirmed SUBSCRIBED, and only while the app is visible.
  useRealtimeResource({
    subscribe: subscribeToRestaurant,
    load: loadRestaurant,
    isVisible,
    fallbackMs: 120000,
    enabled: hasValidId,
  });

  const handleAddToCart = (item: MenuItem) => {
    if (isMenuItemSoldOut(item)) {
      return;
    }

    if (!isCovered) {
      // Was `Alert.alert`, i.e. nothing at all on app.feasty.com.ng: the tap
      // added no item, moved no cart badge and explained nothing, so Add read
      // as a broken button. Sticky, because this is the only explanation the
      // customer gets and it is longer than a glance.
      showNotice({
        tone: 'info',
        title: COVERAGE_COMING_SOON_TITLE,
        message: COVERAGE_COMING_SOON_COPY,
        durationMs: null,
      });
      return;
    }

    addItem(
      {
        id: item.id,
        name: item.name,
        price: item.price,
        quantity: 1,
        restaurantId: id as string,
        restaurantName: restaurant?.name ?? 'Restaurant',
      },
      id as string,
      restaurant?.name ?? 'Restaurant'
    );
    setCartButtonScale(1.25);
    setTimeout(() => setCartButtonScale(1), 180);
    showNotice({
      tone: 'success',
      title: 'Added to cart',
      message: 'Item saved. You can keep browsing or open your cart.',
    });
  };

  // A timed sold-out meal comes back on its own with no write, so no Realtime
  // event announces it. Re-sort and re-enable it at that moment instead of
  // leaving it greyed until something else refreshes the screen.
  useEffect(() => {
    const now = new Date();
    let nextChangeMs = Number.POSITIVE_INFINITY;
    menu.forEach((category) =>
      category.items.forEach((item) => {
        const backAt = getMenuItemBackAt(item, now);
        if (backAt && backAt.getTime() < nextChangeMs) {
          nextChangeMs = backAt.getTime();
        }
      })
    );

    if (!Number.isFinite(nextChangeMs)) {
      return;
    }

    // Capped: setTimeout overflows past ~24.8 days, and a screen left open
    // that long can simply re-check a day later.
    const delayMs = Math.min(Math.max(nextChangeMs - now.getTime(), 0) + 500, 86_400_000);
    const timer = setTimeout(() => {
      setMenu((current) => current.map((category) => ({ ...category, items: sortSoldOutLast(category.items) })));
    }, delayMs);

    return () => clearTimeout(timer);
  }, [menu]);

  const visibleMenu = useMemo(() => {
    if (!selectedCategory) {
      return menu;
    }

    return menu.filter((category) => category.category === selectedCategory);
  }, [menu, selectedCategory]);

  const availability = restaurant ? getRestaurantAvailability(restaurant, deliveryLocation) : null;
  const availabilityBadge = availability ? getRestaurantAvailabilityBadge(availability) : null;
  const operatingHoursLabel = restaurant ? getRestaurantOperatingHoursLabel(restaurant) : null;
  // Parsed, not truthiness-tested: a restaurant offering FREE delivery has a
  // deliveryFee of 0, which the old `deliveryFee ? … : 'Pending'` rendered as
  // "Delivery Pending" while the cart and the server both charged nothing.
  const deliveryFeeAmount = restaurant ? resolveDeliveryFeeAmount(restaurant.deliveryFee) : null;
  const deliveryEtaLabel = restaurant ? formatDeliveryEta(restaurant.deliveryTime) : null;
  const cartFooterBottom = insets.bottom + 92;
  const handleBack = () => {
    if (router.canGoBack()) {
      router.back();
      return;
    }

    router.replace('/home' as never);
  };

  if (loading) {
    return (
      <SkeletonScreen>
        <SkeletonDetail />
      </SkeletonScreen>
    );
  }

  if (!restaurant) {
    return (
      <View style={styles.centered}>
        <Text style={styles.emptyTitle}>Restaurant not found</Text>
        <Text style={styles.emptyCopy}>This store is no longer available or has not been published yet.</Text>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <FlatList
        ListHeaderComponent={
          <View>
            <View style={styles.heroShell}>
              <RemoteImage
                uri={restaurant.image}
                style={styles.restaurantImage}
                fallback={
                  <View style={styles.restaurantImageFallback}>
                    <Text style={styles.restaurantImageFallbackText}>{restaurant.name?.slice(0, 1)?.toUpperCase() ?? 'R'}</Text>
                  </View>
                }
              />

              <View style={styles.heroOverlay}>
                <TouchableOpacity style={styles.heroBackButton} onPress={handleBack}>
                  <FontAwesome name="arrow-left" size={16} color="#ffffff" />
                </TouchableOpacity>
              </View>

              <ScreenColumn measure="feed">
                <Animated.View entering={FadeInDown.delay(120).duration(500)} style={styles.summaryCard}>
                  <RestaurantLogoBadge
                    logoImage={restaurant.logoImage}
                    name={restaurant.name}
                    size={56}
                    style={styles.summaryLogo}
                  />
                  <View style={styles.summaryHeader}>
                    <View style={styles.summaryHeaderCopy}>
                      <Text style={styles.name}>{restaurant.name}</Text>
                      <Text style={styles.cuisine}>{restaurant.cuisine ?? 'Cuisine coming soon'}</Text>
                    </View>
                    <RestaurantFavoriteButton restaurantId={restaurant.id} />
                  </View>

                  <View style={styles.factsRow}>
                    {/* First pill in the row, so the rating reads before the
                        logistics. An unrated kitchen shows "New" here rather
                        than dropping the pill: the facts row wraps, and a pill
                        that comes and goes reflows the ones after it. */}
                    <RestaurantRating restaurant={restaurant} variant="pill" />
                    {/* No pill at all when the partner published no estimate. The
                        old `?? '25-35 min'` quoted every unconfigured kitchen the
                        same invented delivery promise, right beside the facts that
                        are real. */}
                    {deliveryEtaLabel ? <Text style={styles.factPill}>ETA {deliveryEtaLabel}</Text> : null}
                    <Text
                      style={[
                        styles.factPill,
                        availabilityBadge === 'Closed' ? styles.closedBadge : null,
                        availabilityBadge === 'Closed' ? styles.closedBadgeText : null,
                      ]}
                    >
                      {restaurant.isOpen === false ? 'Closed' : availabilityBadge ?? 'Open'}
                    </Text>
                    <Text style={styles.factPill}>
                      {restaurant.supportsDelivery === true
                        ? `Delivery ${deliveryFeeAmount === null ? 'Pending' : formatMoney(deliveryFeeAmount)}`
                        : 'Delivery coming soon'}
                    </Text>
                  </View>

                  {restaurant.description ? <Text style={styles.description}>{restaurant.description}</Text> : null}

                  <View style={styles.metaPanel}>
                    <Text style={styles.metaPanelText}>{restaurant.address ?? 'Address details coming soon'}</Text>
                    <Text style={styles.metaPanelText}>
                      Minimum order {formatPlainNumber(restaurant.minOrder)}
                    </Text>
                    {operatingHoursLabel ? (
                      <Text style={styles.metaPanelText}>Open daily {operatingHoursLabel}</Text>
                    ) : null}
                  </View>

                  {restaurant.supportsDelivery !== true && restaurant.supportsPickup !== false ? (
                    <Text style={styles.noticeText}>Pickup only for now — delivery is coming soon.</Text>
                  ) : null}
                </Animated.View>
              </ScreenColumn>
            </View>

            {menu.length > 0 ? (
              <Animated.View entering={FadeInDown.delay(180).duration(500)} style={[styles.categorySection, screenColumn.feed]}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.categoryRow}>
                  {menu.map((category) => {
                    const active = selectedCategory === category.category;
                    return (
                      <TouchableOpacity
                        key={category.category}
                        style={[styles.categoryChip, active ? styles.categoryChipActive : null]}
                        onPress={() => setSelectedCategory(category.category)}
                      >
                        <Text style={active ? styles.categoryChipActiveText : styles.categoryChipText}>{category.category}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              </Animated.View>
            ) : null}
          </View>
        }
        data={visibleMenu}
        keyExtractor={(item) => item.category}
        renderItem={({ item: category, index }) => (
          <Animated.View entering={FadeIn.delay(120 + index * 80).duration(350)} style={[styles.categoryContainer, screenColumn.feed]}>
            <View style={styles.categoryHeader}>
              <Text style={styles.categoryTitle}>{category.category}</Text>
              <Text style={styles.categoryCount}>{category.items.length} meals</Text>
            </View>
            {category.items.map((menuItem) => {
              const soldOut = isMenuItemSoldOut(menuItem);
              const backAtLabel = soldOut ? getMenuItemBackAtLabel(menuItem) : null;
              const addDisabled = soldOut || restaurant.isOpen === false;

              return (
              <View
                key={menuItem.id}
                style={[
                  styles.menuItemCard,
                  soldOut ? styles.menuItemCardSoldOut : null,
                  menuItem.id === highlightId ? styles.menuItemCardHighlighted : null,
                ]}
              >
                <RemoteImage
                  uri={menuItem.image}
                  style={[styles.menuItemImage, soldOut ? styles.menuItemImageSoldOut : null]}
                  fallback={
                    <ImagePlaceholder
                      style={[styles.menuItemImage, soldOut ? styles.menuItemImageSoldOut : null]}
                      size={20}
                    />
                  }
                />
                <View style={styles.menuItemInfo}>
                  {menuItem.id === highlightId ? (
                    <View style={styles.matchTag}>
                      <FontAwesome name="search" size={10} color={customerTheme.textOnBrand} />
                      <Text style={styles.matchTagText}>Your search match</Text>
                    </View>
                  ) : null}
                  {soldOut ? (
                    <View style={styles.soldOutRow}>
                      <View style={styles.soldOutBadge}>
                        <Text style={styles.soldOutBadgeText}>Sold out</Text>
                      </View>
                      {backAtLabel ? <Text style={styles.soldOutBackAt}>{backAtLabel}</Text> : null}
                    </View>
                  ) : null}
                  <Text style={[styles.itemName, soldOut ? styles.itemNameSoldOut : null]} numberOfLines={1}>
                    {menuItem.name}
                  </Text>
                  {menuItem.description ? (
                    <Text style={styles.itemDesc} numberOfLines={2}>{menuItem.description}</Text>
                  ) : null}
                  <Text style={[styles.itemPrice, soldOut ? styles.itemPriceSoldOut : null]}>
                    {formatMoney(menuItem.price)}
                  </Text>
                </View>
                <TouchableOpacity
                  style={[
                    styles.addButton,
                    soldOut
                      ? styles.addButtonSoldOut
                      : restaurant.isOpen === false || !isCovered
                        ? styles.addButtonDisabled
                        : null,
                  ]}
                  onPress={() => handleAddToCart(menuItem)}
                  // Intentionally NOT `restaurant.isOpen === false || !isCovered` here: a
                  // disabled TouchableOpacity swallows the press entirely, so an out-of-coverage
                  // customer must still be able to tap Add and receive handleAddToCart's
                  // COVERAGE_COMING_SOON explanation, rather than hit a dead button with no
                  // feedback. The disabled STYLE reflects both conditions; `disabled` itself
                  // stays keyed only on isOpen.
                  //
                  // Sold out IS disabled outright: the badge on the row is the
                  // whole explanation, and the server would refuse it anyway.
                  disabled={addDisabled}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: addDisabled }}
                  accessibilityLabel={
                    soldOut
                      ? `${menuItem.name} is sold out${backAtLabel ? `. ${backAtLabel}` : ''}`
                      : `Add ${menuItem.name} to cart`
                  }
                >
                  <FontAwesome
                    name="plus"
                    size={16}
                    color={soldOut ? customerTheme.textMuted : customerTheme.textOnBrand}
                  />
                </TouchableOpacity>
              </View>
              );
            })}
          </Animated.View>
        )}
        contentContainerStyle={styles.container}
        ListEmptyComponent={
          <ScreenColumn measure="feed">
            <View style={styles.emptyState}>
              <Text style={styles.emptyTitle}>Menu coming soon</Text>
              <Text style={styles.emptyCopy}>This restaurant has not published any available meals yet.</Text>
            </View>
          </ScreenColumn>
        }
      />

      {totalItemsInCart > 0 ? (
        <Animated.View style={[styles.cartFooter, { bottom: cartFooterBottom }, cartButtonStyle]}>
          <TouchableOpacity style={styles.viewCartButton} onPress={() => router.push('/cart')}>
            <View>
              <Text style={styles.viewCartLabel}>Cart ready</Text>
              <Text style={styles.viewCartText}>View cart ({totalItemsInCart} items)</Text>
            </View>
            <FontAwesome name="arrow-right" size={16} color="#ffffff" />
          </TouchableOpacity>
        </Animated.View>
      ) : null}

      {notice}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    backgroundColor: customerTheme.background,
    flex: 1,
  },
  container: {
    paddingBottom: 220,
  },
  centered: {
    alignItems: 'center',
    backgroundColor: customerTheme.background,
    flex: 1,
    justifyContent: 'center',
    padding: 24,
  },
  heroShell: {
    marginBottom: 12,
  },
  restaurantImage: {
    height: 248,
    width: '100%',
  },
  restaurantImageFallback: {
    alignItems: 'center',
    backgroundColor: customerTheme.surfaceStrong,
    height: 248,
    justifyContent: 'center',
    width: '100%',
  },
  restaurantImageFallbackText: {
    color: customerTheme.accentStrong,
    fontSize: 62,
    fontWeight: '800',
  },
  heroOverlay: {
    left: 18,
    position: 'absolute',
    top: 18,
  },
  heroBackButton: {
    alignItems: 'center',
    backgroundColor: 'rgba(22,36,51,0.52)',
    // radius.pill, not radius.xl: xl (20) only read as a circle because it
    // happened to equal half of the old 40pt box. The box is now the 44pt tap
    // target -- the only control that leaves this screen was 4pt under it.
    borderRadius: radius.pill,
    height: MIN_TAP_TARGET,
    justifyContent: 'center',
    width: MIN_TAP_TARGET,
  },
  summaryCard: {
    backgroundColor: customerTheme.surface,
    borderRadius: radius['2xl'],
    marginHorizontal: 16,
    marginTop: -32,
    padding: 20,
    paddingTop: 34,
  },
  summaryLogo: {
    left: 20,
    position: 'absolute',
    top: -28,
  },
  summaryHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  summaryHeaderCopy: {
    flex: 1,
    marginRight: 12,
  },
  name: {
    color: customerTheme.text,
    fontSize: 28,
    fontWeight: '800',
  },
  cuisine: {
    color: customerTheme.textMuted,
    fontSize: 15,
    marginTop: 6,
  },
  closedBadge: {
    backgroundColor: customerTheme.warningSoft,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  closedBadgeText: {
    color: customerTheme.warningText,
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  factsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 14,
  },
  factPill: {
    backgroundColor: customerTheme.surfaceMuted,
    borderRadius: radius.pill,
    color: customerTheme.accentStrong,
    fontSize: 12,
    fontWeight: '700',
    marginRight: 10,
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  description: {
    color: customerTheme.textMuted,
    fontSize: 14,
    lineHeight: 21,
    marginTop: 14,
  },
  metaPanel: {
    backgroundColor: customerTheme.surfaceMuted,
    borderRadius: radius.xl,
    marginTop: 16,
    padding: 14,
  },
  metaPanelText: {
    color: customerTheme.textSoft,
    fontSize: 13,
    lineHeight: 19,
    marginTop: 4,
  },
  noticeText: {
    color: customerTheme.warningText,
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 19,
    marginTop: 14,
  },
  categorySection: {
    marginTop: 8,
  },
  categoryRow: {
    paddingHorizontal: 16,
    paddingRight: 28,
  },
  categoryChip: {
    backgroundColor: customerTheme.surface,
    borderColor: customerTheme.border,
    borderRadius: radius.pill,
    borderWidth: 1,
    // 39pt as measured; these are how a customer moves around a long menu.
    justifyContent: 'center',
    marginRight: 10,
    minHeight: MIN_TAP_TARGET,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  categoryChipActive: {
    backgroundColor: customerTheme.accentStrong,
    borderColor: customerTheme.accentStrong,
  },
  categoryChipText: {
    color: customerTheme.text,
    fontSize: 13,
    fontWeight: '700',
  },
  categoryChipActiveText: {
    color: customerTheme.textOnBrand,
    fontSize: 13,
    fontWeight: '700',
  },
  categoryContainer: {
    marginTop: 18,
    paddingHorizontal: 16,
  },
  categoryHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  categoryTitle: {
    color: customerTheme.text,
    fontSize: 22,
    fontWeight: '800',
  },
  categoryCount: {
    color: customerTheme.textMuted,
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  menuItemCard: {
    alignItems: 'stretch',
    backgroundColor: customerTheme.surface,
    borderColor: customerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    flexDirection: 'row',
    marginBottom: 10,
    minHeight: 92,
    overflow: 'hidden',
  },
  // Sold out: a muted card, a faded photo and secondary-colour copy. The text
  // uses text.secondary (4.5:1 or better on the muted surface) rather than an
  // opacity dim, so the name and price stay readable.
  menuItemCardSoldOut: {
    backgroundColor: customerTheme.surfaceMuted,
  },
  menuItemImageSoldOut: {
    opacity: 0.45,
  },
  soldOutRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 6,
  },
  soldOutBadge: {
    backgroundColor: customerTheme.hero,
    borderRadius: radius.pill,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  soldOutBadgeText: {
    color: customerTheme.textOnInverse,
    fontSize: 11,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  soldOutBackAt: {
    color: customerTheme.text,
    fontSize: 12,
    fontWeight: '700',
  },
  itemNameSoldOut: {
    color: customerTheme.textMuted,
  },
  itemPriceSoldOut: {
    color: customerTheme.textMuted,
  },
  menuItemCardHighlighted: {
    borderColor: customerTheme.accentStrong,
    borderWidth: 2,
  },
  matchTag: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: customerTheme.accentStrong,
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: 4,
    marginBottom: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  matchTagText: {
    color: customerTheme.textOnBrand,
    fontSize: 10,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  menuItemImage: {
    alignSelf: 'stretch',
    backgroundColor: customerTheme.surfaceMuted,
    width: 116,
  },
  menuItemInfo: {
    flex: 1,
    padding: 12,
  },
  itemName: {
    color: customerTheme.text,
    fontSize: 15,
    fontWeight: '800',
  },
  itemDesc: {
    color: customerTheme.textMuted,
    fontSize: 12,
    lineHeight: 16,
    marginTop: 4,
  },
  itemPrice: {
    color: customerTheme.accentStrong,
    fontSize: 14,
    fontWeight: '800',
    marginTop: 4,
  },
  addButton: {
    alignItems: 'center',
    // `alignSelf: 'center'` centres the button on rows that size to their own
    // content (a description can push a row well past the 92pt minimum), so
    // this stays stable at every row height instead of chasing one measured
    // case with a margin tuned to it.
    alignSelf: 'center',
    backgroundColor: customerTheme.accentStrong,
    borderRadius: MIN_TAP_TARGET / 2,
    height: MIN_TAP_TARGET,
    justifyContent: 'center',
    marginRight: 12,
    width: MIN_TAP_TARGET,
  },
  // Was a solid '#b9b0a0' fill, which put the white label at 2.17:1 -- the same
  // defect as the partner order screen's disabled action. Dimming the real
  // colour keeps the hue (this button is still pressable when the customer is
  // out of coverage, so it must not read as dead) and keeps the label legible.
  addButtonDisabled: {
    opacity: 0.5,
  },
  // Same 44pt box, grey instead of brand green: it cannot be pressed at all.
  addButtonSoldOut: {
    backgroundColor: customerTheme.surfaceStrong,
  },
  emptyState: {
    alignItems: 'center',
    backgroundColor: customerTheme.surface,
    borderRadius: radius['2xl'],
    marginHorizontal: 16,
    marginTop: 20,
    padding: 24,
  },
  emptyTitle: {
    color: customerTheme.text,
    fontSize: 18,
    fontWeight: '800',
  },
  emptyCopy: {
    color: customerTheme.textMuted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 8,
    textAlign: 'center',
  },
  // The padding moved to the button below. This footer is a plain View, so
  // every one of these 14 points looked like the cart bar and none of it took
  // a tap -- the same defect as the Input whose 48pt field only accepted a
  // press in its middle 22. Identical pixels, and now the whole bar is live.
  cartFooter: {
    ...elevation.lg,
    backgroundColor: customerTheme.hero,
    borderRadius: radius['2xl'],
    left: 14,
    position: 'absolute',
    right: 14,
  },
  viewCartButton: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    padding: 14,
  },
  viewCartLabel: {
    color: customerTheme.accentSoft,
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  viewCartText: {
    color: '#ffffff',
    fontSize: 18,
    fontWeight: '600',
    marginTop: 4,
  },
});
