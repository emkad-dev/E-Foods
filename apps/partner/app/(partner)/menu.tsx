import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Image,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import FormScreen from '../../src/components/FormScreen';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BusyLabel, MIN_TAP_TARGET, radius, useNotice } from '@feasty/design-system';
import {
  formatBackAtLabel,
  getMenuItemBackAt,
  getMenuItemBackAtLabel,
  isMenuItemSoldOut,
  type MenuItemAvailabilityFields,
} from '../../../../packages/domain/src/menuItemAvailability';
import { toUserMessage } from '../../../../packages/observability/src/userMessage';
import LoadingSkeleton from '../../src/components/LoadingSkeleton';
import SoldOutUntilSheet from '../../src/components/SoldOutUntilSheet';
import { describeMealPhotoDenial, pickMealPhoto, type MealPhotoSource } from '../../src/services/mealPhotoPicker';
import { uploadRestaurantAsset } from '../../src/services/restaurantAssetUpload';
import { useAuth } from '../../src/contexts/AuthContext';
import { usePartnerRestaurant } from '../../src/hooks/usePartnerRestaurant';
import {
  savePartnerRestaurantMenu,
  setPartnerMenuItemAvailability,
  type PartnerMenuCategoryInput,
} from '../../src/services/partnerRestaurantActions';
import { partnerTheme } from '../../src/theme/palette';
import { SCREEN_TITLE_SIZE, SCREEN_TITLE_WEIGHT, SCREEN_TOP_INSET } from '../../src/theme/screenChrome';
import { switchColorProps, switchControlStyle } from '../../src/theme/switchControl';

// Mirrors _shared/availability.ts's isMenuItemAvailable on the display side
// only (no order-placement decision is made here — that stays server-side).
// Unavailable when isAvailable === false (manual, indefinite) OR
// unavailableUntil is still in the future (timed, auto-resumes with no
// partner action once it passes). Shared with the customer app so the two
// screens can never disagree about which meals are sold out.
const isItemCurrentlyUnavailable = (item: MenuItemAvailabilityFields) => isMenuItemSoldOut(item);

type AvailabilityTarget = { id: string; name: string } & MenuItemAvailabilityFields;

const toSlug = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const MENU_CATEGORY_OPTIONS = [
  { id: 'rice', label: 'Rice' },
  { id: 'swallow', label: 'Swallow' },
  { id: 'soups', label: 'Soups' },
  { id: 'proteins', label: 'Proteins' },
  { id: 'snacks', label: 'Snacks' },
  { id: 'drinks', label: 'Drinks' },
] as const;

type MenuCategoryId = (typeof MENU_CATEGORY_OPTIONS)[number]['id'];

const getMenuCategoryLabel = (categoryId: string) =>
  MENU_CATEGORY_OPTIONS.find((categoryOption) => categoryOption.id === categoryId)?.label ?? 'Rice';

const inferMenuCategoryId = (value: string): MenuCategoryId => {
  const normalizedValue = value.trim().toLowerCase();

  if (/(rice|jollof|ofada|biryani)/.test(normalizedValue)) {
    return 'rice';
  }

  if (/(swallow|amala|eba|fufu|semo|pounded yam)/.test(normalizedValue)) {
    return 'swallow';
  }

  if (/(soup|egusi|efo|ogbono|banga|okra|oha|afang)/.test(normalizedValue)) {
    return 'soups';
  }

  if (/(chicken|beef|fish|turkey|goat|suya|protein|meat)/.test(normalizedValue)) {
    return 'proteins';
  }

  if (/(drink|juice|water|soda|zobo|smoothie|tea|coffee)/.test(normalizedValue)) {
    return 'drinks';
  }

  return 'snacks';
};

const normalizeMenuItemCategory = (categoryName: string, item: { categoryId?: string; categoryLabel?: string }) => {
  const existingCategoryId = MENU_CATEGORY_OPTIONS.find((categoryOption) => categoryOption.id === item.categoryId)?.id;
  const categoryId = existingCategoryId ?? inferMenuCategoryId(item.categoryLabel ?? categoryName);

  return {
    categoryId,
    categoryLabel: item.categoryLabel ?? getMenuCategoryLabel(categoryId),
  };
};

export default function PartnerMenuScreen() {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { user } = useAuth();
  const { error, loading, reload, restaurant } = usePartnerRestaurant();
  // Local: usePartnerRestaurant has no "refreshing" flag of its own to reuse.
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const handlePullRefresh = useCallback(async () => {
    setPullRefreshing(true);
    try {
      await reload();
    } finally {
      setPullRefreshing(false);
    }
  }, [reload]);
  // Every outcome on this screen used to go to `Alert`, which is
  // `class Alert { static alert() {} }` in react-native-web - nothing at all on
  // partner.feasty.com.ng. The `error` above belongs to usePartnerRestaurant and
  // carries LOAD failures only, so a failed availability toggle left the row
  // looking unchanged while customers kept ordering a dish that is not
  // available, and the add-meal form refused to submit with the button reading
  // as broken.
  //
  // Floating: "Sold out" / "Back in stock" fires from an arbitrary row of a
  // potentially long menu, so an inline notice would render wherever that row
  // happens to be. The offset clears the tab bar on narrow layouts; the wide
  // layout uses a sidebar and has none.
  const { notice, showNotice } = useNotice({
    placement: 'floating',
    offsetBottom: width >= 1024 ? insets.bottom + 16 : insets.bottom + 86,
  });
  const [saving, setSaving] = useState(false);
  const [togglingItemId, setTogglingItemId] = useState<string | null>(null);
  // The meal whose "Sold out" was tapped, while the how-long sheet is open.
  const [soldOutTarget, setSoldOutTarget] = useState<AvailabilityTarget | null>(null);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [categoryId, setCategoryId] = useState<MenuCategoryId>('rice');
  const [itemName, setItemName] = useState('');
  const [itemDescription, setItemDescription] = useState('');
  const [itemPrice, setItemPrice] = useState('');
  const [itemImage, setItemImage] = useState('');
  const [isAvailable, setIsAvailable] = useState(true);
  // The edited meal's live timed sold-out window, if it has one. Kept so that
  // saving the form (say, a price change) leaves "back at 15:00" in place
  // instead of either bringing the meal back early or making it sold out for
  // good.
  const [editingBackAt, setEditingBackAt] = useState<string | null>(null);

  // A timed window can end while the form is open. The server then treats the
  // meal as available, so the switch flips on at that moment: saving must
  // never contradict what the switch shows.
  useEffect(() => {
    if (!editingBackAt) {
      return;
    }

    const delayMs = Math.min(Math.max(Date.parse(editingBackAt) - Date.now(), 0), 86_400_000);
    const timer = setTimeout(() => {
      if (Date.parse(editingBackAt) <= Date.now()) {
        setEditingBackAt(null);
        setIsAvailable(true);
      }
    }, delayMs);

    return () => clearTimeout(timer);
  }, [editingBackAt]);

  const [uploadingPhoto, setUploadingPhoto] = useState<MealPhotoSource | null>(null);

  const handlePickMealPhoto = async (source: MealPhotoSource) => {
    if (!user) {
      showNotice({ tone: 'error', title: 'Session expired', message: 'Sign in again before uploading photos.' });
      return;
    }

    try {
      const picked = await pickMealPhoto(source);

      if (picked.status === 'denied') {
        showNotice({ tone: 'error', ...describeMealPhotoDenial(picked.source, picked.canAskAgain) });
        return;
      }

      if (picked.status !== 'picked') {
        return;
      }

      setUploadingPhoto(source);
      // Same compression and size budget as every other restaurant image
      // (imageBudget via uploadRestaurantAsset), whichever source it came from.
      const publicUrl = await uploadRestaurantAsset({
        kind: 'covers',
        ownerId: user.uid,
        uri: picked.uri,
        fileNamePrefix: 'meal-',
      });
      setItemImage(publicUrl);
    } catch (nextError: any) {
      showNotice({
        tone: 'error',
        title: 'Upload failed',
        message: toUserMessage(nextError, 'Unable to upload this photo right now.'),
      });
    } finally {
      setUploadingPhoto(null);
    }
  };

  const menu = useMemo(() => restaurant?.menu ?? [], [restaurant?.menu]);
  const totalMeals = useMemo(() => menu.reduce((sum, menuCategory) => sum + menuCategory.items.length, 0), [menu]);
  const availableMeals = useMemo(
    () =>
      menu.reduce(
        (sum, menuCategory) => sum + menuCategory.items.filter((item) => !isItemCurrentlyUnavailable(item)).length,
        0
      ),
    [menu]
  );

  const resetForm = () => {
    setEditingItemId(null);
    setCategoryId('rice');
    setItemName('');
    setItemDescription('');
    setItemPrice('');
    setItemImage('');
    setIsAvailable(true);
    setEditingBackAt(null);
  };

  const handleSaveItem = async () => {
    if (!restaurant?.id || !user) {
      showNotice({
        tone: 'error',
        title: 'Store setup needed',
        message: 'Create or link a restaurant record on the Store tab before adding meals.',
      });
      return;
    }

    if (!categoryId || !itemName.trim() || !itemPrice.trim()) {
      showNotice({
        tone: 'error',
        title: 'Missing details',
        message: 'Add a category, meal name, and price before saving.',
      });
      return;
    }

    const parsedPrice = Number.parseFloat(itemPrice);

    if (!Number.isFinite(parsedPrice)) {
      showNotice({
        tone: 'error',
        title: 'Invalid price',
        message: 'Use a valid numeric price for this meal.',
      });
      return;
    }

    setSaving(true);

    try {
      const normalizedCategory = getMenuCategoryLabel(categoryId);
      const itemId = editingItemId ?? `${toSlug(itemName)}-${Date.now()}`;
      const nextMenu: PartnerMenuCategoryInput[] = [...menu].map((menuCategory) => ({
        category: menuCategory.category,
        items: menuCategory.items.map((item) => {
          const normalizedItemCategory = normalizeMenuItemCategory(menuCategory.category, item);

          return {
            ...item,
            ...normalizedItemCategory,
            description: item.description ?? '',
          };
        }),
      }));
      const categoryIndex = nextMenu.findIndex(
        (menuCategory) =>
          menuCategory.category.trim().toLowerCase() === normalizedCategory.toLowerCase() ||
          menuCategory.items.some((item) => item.categoryId === categoryId)
      );

      const nextItem = {
        id: itemId,
        name: itemName.trim(),
        description: itemDescription.trim(),
        price: parsedPrice,
        categoryId,
        categoryLabel: normalizedCategory,
        image: itemImage.trim() || undefined,
        // Switch on: available, any window cleared. Switch off with a live
        // timed window: keep the timed form (isAvailable true + the until,
        // which the server stores as "sold out until then"). Switch off
        // otherwise: sold out until turned back on.
        ...(isAvailable
          ? { isAvailable: true, unavailableUntil: null }
          : editingBackAt
            ? { isAvailable: true, unavailableUntil: editingBackAt }
            : { isAvailable: false, unavailableUntil: null }),
      };

      if (categoryIndex >= 0) {
        const existingItemIndex = nextMenu[categoryIndex].items.findIndex((item) => item.id === itemId);

        if (existingItemIndex >= 0) {
          nextMenu[categoryIndex].items[existingItemIndex] = nextItem;
        } else {
          nextMenu[categoryIndex].items.push(nextItem);
        }
      } else {
        nextMenu.push({
          category: normalizedCategory,
          items: [nextItem],
        });
      }

      await savePartnerRestaurantMenu(restaurant.id, nextMenu);
      resetForm();
      showNotice({
        tone: 'success',
        title: 'Menu saved',
        message: `${nextItem.name} is now available in ${normalizedCategory}.`,
      });
    } catch (nextError: any) {
      showNotice({
        tone: 'error',
        title: 'Save failed',
        message: toUserMessage(nextError, 'Unable to save this menu item right now.'),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleEditItem = (
    categoryName: string,
    item: {
      description?: string;
      id: string;
      image?: string;
      isAvailable?: boolean;
      unavailableUntil?: string | null;
      name: string;
      price: number;
      categoryId?: string;
      categoryLabel?: string;
    }
  ) => {
    setEditingItemId(item.id);
    const nextCategoryId = MENU_CATEGORY_OPTIONS.find(
      (categoryOption) =>
        categoryOption.id === item.categoryId ||
        categoryOption.label.toLowerCase() === (item.categoryLabel ?? categoryName).trim().toLowerCase() ||
        categoryOption.label.toLowerCase() === categoryName.trim().toLowerCase()
    )?.id;
    setCategoryId(nextCategoryId ?? inferMenuCategoryId(item.categoryLabel ?? categoryName));
    setItemName(item.name);
    setItemDescription(item.description ?? '');
    setItemPrice(String(item.price));
    setItemImage(item.image ?? '');
    // Reflects whether it can be ordered NOW: a meal sold out until 15:00
    // shows the switch off, not on.
    setIsAvailable(!isItemCurrentlyUnavailable(item));
    setEditingBackAt(getMenuItemBackAt(item)?.toISOString() ?? null);
  };

  const handleRemoveItem = async (categoryName: string, itemId: string) => {
    if (!restaurant?.id || !user) {
      return;
    }

    setSaving(true);

    try {
      const nextMenu = menu
        .map((menuCategory) => {
          if (menuCategory.category !== categoryName) {
            return {
              category: menuCategory.category,
              items: menuCategory.items.map((item) => {
                const normalizedItemCategory = normalizeMenuItemCategory(menuCategory.category, item);

                return {
                  ...item,
                  ...normalizedItemCategory,
                  description: item.description ?? '',
                };
              }),
            };
          }

          return {
            ...menuCategory,
            items: menuCategory.items
              .filter((item) => item.id !== itemId)
              .map((item) => {
                const normalizedItemCategory = normalizeMenuItemCategory(menuCategory.category, item);

                return {
                  ...item,
                  ...normalizedItemCategory,
                  description: item.description ?? '',
                };
              }),
          };
        })
        .filter((menuCategory) => menuCategory.items.length > 0);

      await savePartnerRestaurantMenu(restaurant.id, nextMenu);

      if (editingItemId === itemId) {
        resetForm();
      }
    } catch (nextError: any) {
      showNotice({
        tone: 'error',
        title: 'Remove failed',
        message: toUserMessage(nextError, 'Unable to remove this meal right now.'),
      });
    } finally {
      setSaving(false);
    }
  };

  // Task 16 (F2): "Sold out" / "Back in stock" flips this single item's
  // availability via the dedicated partnerSetMenuItemAvailability RPC,
  // without touching (or re-validating) any other item on the menu.
  // "Back in stock" is one tap and clears any window. "Sold out" first asks
  // for how long (SoldOutUntilSheet): until turned back on (manual), or a
  // time after which it comes back on its own with no further action.
  const handleToggleItemAvailability = (item: AvailabilityTarget) => {
    if (isItemCurrentlyUnavailable(item)) {
      void saveItemAvailability(item, { isAvailable: true });
      return;
    }

    setSoldOutTarget(item);
  };

  const handleChooseSoldOutUntil = (unavailableUntil: string | null) => {
    const item = soldOutTarget;
    setSoldOutTarget(null);

    if (item) {
      void saveItemAvailability(item, { isAvailable: false, unavailableUntil });
    }
  };

  const saveItemAvailability = async (
    item: AvailabilityTarget,
    change: { isAvailable: boolean; unavailableUntil?: string | null }
  ) => {
    if (!restaurant?.id) {
      return;
    }

    const nextIsAvailable = change.isAvailable;
    setTogglingItemId(item.id);

    try {
      await setPartnerMenuItemAvailability({
        isAvailable: nextIsAvailable,
        itemId: item.id,
        restaurantId: restaurant.id,
        unavailableUntil: change.unavailableUntil ?? null,
      });
    } catch (nextError: any) {
      // Sticky, as errors default to: the row's label has not flipped, and
      // until the partner reads this they will believe a sold-out dish is off
      // the menu while customers can still order it.
      showNotice({
        tone: 'error',
        title: 'Update failed',
        message: toUserMessage(
          nextError,
          `Unable to mark "${item.name}" ${nextIsAvailable ? 'available' : 'unavailable'} right now.`
        ),
      });
    } finally {
      setTogglingItemId(null);
    }
  };

  // Raised once on mount and never again (usePartnerRestaurant only ever lowers
  // it), so this cannot flash over a realtime refresh. Without it the screen
  // rendered from a null restaurant during the first load: the summary read
  // 0 categories, 0 meals, 0 live now, and the editor told a partner with a
  // full menu to "set up or link a restaurant". Account, profile and
  // store-details already had this guard; this screen was the one without it.
  if (loading) {
    return <LoadingSkeleton mode="menu" />;
  }

  return (
    // Wrapped rather than used as the root because the floating notice
    // positions itself absolutely: inside a ScrollView that would anchor it to
    // the bottom of the CONTENT and let it scroll away.
    <View style={styles.screen}>
      <FormScreen
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingTop: insets.top + SCREEN_TOP_INSET }]}
        refreshControl={
          <RefreshControl
            refreshing={pullRefreshing}
            onRefresh={handlePullRefresh}
            tintColor={partnerTheme.brandGreen}
            colors={[partnerTheme.brandGreen]}
          />
        }
      >
        <Text style={styles.title}>Menu builder</Text>
        <Text style={styles.subtitle}>
          Shape the dishes customers will see first. Keep names clean, pricing accurate, and descriptions short enough to scan fast.
        </Text>
        {error ? <Text style={styles.errorText}>{error}</Text> : null}

        <View style={styles.summaryCard}>
          <View style={styles.summaryPill}>
            <Text style={styles.summaryValue}>{menu.length}</Text>
            <Text style={styles.summaryLabel}>Categories</Text>
          </View>
          <View style={styles.summaryPill}>
            <Text style={styles.summaryValue}>{totalMeals}</Text>
            <Text style={styles.summaryLabel}>Meals</Text>
          </View>
          <View style={styles.summaryPill}>
            <Text style={styles.summaryValue}>{availableMeals}</Text>
            <Text style={styles.summaryLabel}>Live now</Text>
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Meal editor</Text>
          {!restaurant ? (
            <Text style={styles.emptyCopy}>Set up or link a restaurant on the Store tab before building a menu.</Text>
          ) : null}
          <View style={styles.editorIntro}>
            <Text style={styles.editorIntroTitle}>
              {editingItemId ? 'Update this meal listing' : 'Build a meal customers can trust'}
            </Text>
            <Text style={styles.editorIntroCopy}>
              Pick the food category customers should find this meal under, then add a sharp title and short description.
            </Text>
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.fieldLabel}>Category</Text>
            <Text style={styles.fieldHint}>Choose the customer-facing food group for this meal.</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.categoryPickerRow}>
              {MENU_CATEGORY_OPTIONS.map((categoryOption) => {
                const active = categoryId === categoryOption.id;
                return (
                  <TouchableOpacity
                    key={categoryOption.id}
                    style={[styles.categoryPickerChip, active ? styles.categoryPickerChipActive : null]}
                    onPress={() => setCategoryId(categoryOption.id)}
                  >
                    <Text style={active ? styles.categoryPickerChipTextActive : styles.categoryPickerChipText}>
                      {categoryOption.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.fieldLabel}>Meal name</Text>
            <Text style={styles.fieldHint}>Write the exact name you want customers to remember and reorder.</Text>
            <TextInput
              style={styles.input}
              placeholder="Examples: Chicken Shawarma Wrap, Smoky Jollof Bowl"
              placeholderTextColor={partnerTheme.textMuted}
              value={itemName}
              onChangeText={setItemName}
            />
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.fieldLabel}>Meal description</Text>
            <Text style={styles.fieldHint}>Keep it short and appetizing: ingredients, spice level, portion style, or what comes with it.</Text>
            <TextInput
              style={[styles.input, styles.textArea]}
              placeholder="Examples: Grilled chicken, crunchy vegetables, house sauce, and soft flatbread."
              placeholderTextColor={partnerTheme.textMuted}
              value={itemDescription}
              onChangeText={setItemDescription}
              multiline
            />
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.fieldLabel}>Price</Text>
            <Text style={styles.fieldHint}>Enter the full selling price in naira without commas.</Text>
            <TextInput
              style={styles.input}
              placeholder="Examples: 4500 or 12500"
              placeholderTextColor={partnerTheme.textMuted}
              value={itemPrice}
              onChangeText={setItemPrice}
              keyboardType="decimal-pad"
            />
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.fieldLabel}>Meal photo</Text>
            <Text style={styles.fieldHint}>Optional, but meals with a clear photo sell better. Take one now or choose one you have.</Text>
            {itemImage.trim() ? (
              <Image source={{ uri: itemImage.trim() }} style={styles.photoPreview} accessibilityLabel="Meal photo preview" />
            ) : null}
            <View style={styles.photoActions}>
              <TouchableOpacity
                style={[styles.photoButton, uploadingPhoto ? styles.primaryButtonDisabled : null]}
                onPress={() => handlePickMealPhoto('camera')}
                disabled={uploadingPhoto !== null}
                accessibilityRole="button"
              >
                <BusyLabel
                  busy={uploadingPhoto === 'camera'}
                  label="Take photo"
                  busyLabel="Uploading..."
                  textStyle={styles.photoButtonText}
                />
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.photoButton, uploadingPhoto ? styles.primaryButtonDisabled : null]}
                onPress={() => handlePickMealPhoto('library')}
                disabled={uploadingPhoto !== null}
                accessibilityRole="button"
              >
                <BusyLabel
                  busy={uploadingPhoto === 'library'}
                  label="Choose from gallery"
                  busyLabel="Uploading..."
                  textStyle={styles.photoButtonText}
                />
              </TouchableOpacity>
            </View>
            <Text style={styles.fieldHint}>Or paste a link to a photo that is already online.</Text>
            <TextInput
              style={styles.input}
              placeholder="Example: https://yourcdn.com/meals/chicken-shawarma.jpg"
              placeholderTextColor={partnerTheme.textMuted}
              value={itemImage}
              onChangeText={setItemImage}
            />
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleCopy}>
              <Text style={styles.toggleLabel}>Available for ordering</Text>
              <Text style={styles.toggleHint}>
                {!isAvailable && editingBackAt
                  ? `Sold out for now. ${formatBackAtLabel(new Date(editingBackAt))} on its own.`
                  : 'Turn this off if the meal is sold out or paused for now.'}
              </Text>
            </View>
            <Switch
              style={switchControlStyle}
              value={isAvailable}
              onValueChange={setIsAvailable}
              {...switchColorProps(isAvailable, partnerTheme.accentSoft, partnerTheme.accent)}
            />
          </View>

          <View style={styles.actionRow}>
            <TouchableOpacity
              style={[styles.primaryButton, !restaurant ? styles.primaryButtonDisabled : null]}
              onPress={handleSaveItem}
              disabled={!restaurant || saving || loading}
            >
              <BusyLabel
                busy={saving}
                label={editingItemId ? 'Save meal changes' : 'Add meal'}
                busyLabel="Saving..."
                textStyle={styles.primaryButtonText}
              />
            </TouchableOpacity>
            <TouchableOpacity style={styles.secondaryButton} onPress={resetForm} disabled={saving}>
              <Text style={styles.secondaryButtonText}>{editingItemId ? 'Cancel edit' : 'Reset form'}</Text>
            </TouchableOpacity>
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Live menu</Text>
          <Text style={styles.cardSubtitle}>This is the structure your customer-facing menu will follow once the restaurant is published.</Text>
          {menu.length === 0 ? (
            <View style={styles.emptyPanel}>
              <Text style={styles.emptyPanelTitle}>No categories yet</Text>
              <Text style={styles.emptyCopy}>Start with one strong category and one complete meal so the menu feels intentional from the first save.</Text>
            </View>
          ) : null}
          {menu.map((menuCategory) => (
            <View key={menuCategory.category} style={styles.categoryBlock}>
              <View style={styles.categoryHeader}>
                <Text style={styles.categoryTitle}>{menuCategory.category}</Text>
                <View style={styles.categoryCountPill}>
                  <Text style={styles.categoryCountText}>
                    {menuCategory.items.length} {menuCategory.items.length === 1 ? 'meal' : 'meals'}
                  </Text>
                </View>
              </View>
              {menuCategory.items.map((item) => {
                const itemUnavailable = isItemCurrentlyUnavailable(item);
                const isToggling = togglingItemId === item.id;
                // "Back at 15:00" / "Back tomorrow at 08:00" for the timed form
                // only; a manual sold-out has no time to promise.
                const resumeLabel = itemUnavailable ? getMenuItemBackAtLabel(item) : null;

                return (
                  <View key={item.id} style={[styles.itemRow, itemUnavailable ? styles.itemRowSoldOut : null]}>
                    <View style={styles.itemMeta}>
                      {itemUnavailable ? (
                        <View style={styles.soldOutRow}>
                          <View style={styles.soldOutBadge}>
                            <Text style={styles.soldOutBadgeText}>Sold out</Text>
                          </View>
                          <Text style={styles.soldOutResume}>{resumeLabel ?? 'Until you turn it back on'}</Text>
                        </View>
                      ) : null}
                      <Text style={[styles.itemName, itemUnavailable ? styles.itemNameSoldOut : null]}>{item.name}</Text>
                      <Text style={styles.itemInfo}>
                        {/* A sold-out row already carries the badge above. */}
                        ₦{item.price.toFixed(2)} | {item.categoryLabel ?? menuCategory.category}
                        {itemUnavailable ? '' : ' | Available'}
                      </Text>
                      {item.description ? <Text style={styles.itemDescription}>{item.description}</Text> : null}
                    </View>
                    <View style={styles.itemActions}>
                      <TouchableOpacity
                        style={[styles.inlineAction, itemUnavailable ? styles.inlineAvailabilityOn : styles.inlineAvailabilityOff]}
                        onPress={() => handleToggleItemAvailability(item)}
                        disabled={isToggling}
                      >
                        <BusyLabel
                          busy={isToggling}
                          label={itemUnavailable ? 'Back in stock' : 'Sold out'}
                          busyLabel="Updating..."
                          textStyle={[styles.inlineActionText, itemUnavailable ? styles.inlineAvailabilityOnText : styles.inlineAvailabilityOffText]}
                        />
                      </TouchableOpacity>
                      <TouchableOpacity style={styles.inlineAction} onPress={() => handleEditItem(menuCategory.category, item)}>
                        <Text style={styles.inlineActionText}>Edit</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.inlineAction, styles.inlineDanger]}
                        onPress={() => handleRemoveItem(menuCategory.category, item.id)}
                        disabled={saving}
                      >
                        <Text style={[styles.inlineActionText, styles.inlineDangerText]}>Remove</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                );
              })}
            </View>
          ))}
        </View>
      </FormScreen>
      <SoldOutUntilSheet
        itemName={soldOutTarget?.name ?? null}
        onClose={() => setSoldOutTarget(null)}
        onChoose={handleChooseSoldOutUntil}
      />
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
  title: {
    color: partnerTheme.text,
    fontSize: SCREEN_TITLE_SIZE,
    fontWeight: SCREEN_TITLE_WEIGHT,
  },
  subtitle: {
    color: partnerTheme.textMuted,
    fontSize: 14,
    lineHeight: 21,
    marginTop: 8,
  },
  errorText: {
    color: partnerTheme.dangerText,
    fontSize: 13,
    marginTop: 12,
  },
  summaryCard: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 16,
  },
  summaryPill: {
    backgroundColor: partnerTheme.surface,
    borderColor: partnerTheme.border,
    borderRadius: radius.xl,
    borderWidth: 1,
    flex: 1,
    paddingHorizontal: 14,
    paddingVertical: 16,
  },
  summaryValue: {
    color: partnerTheme.text,
    fontSize: 20,
    fontWeight: '800',
  },
  summaryLabel: {
    color: partnerTheme.textMuted,
    fontSize: 12,
    fontWeight: '700',
    marginTop: 4,
    textTransform: 'uppercase',
  },
  card: {
    backgroundColor: partnerTheme.surface,
    borderRadius: radius.xl,
    marginTop: 14,
    padding: 18,
  },
  cardTitle: {
    color: partnerTheme.text,
    fontSize: 18,
    fontWeight: '800',
    marginBottom: 12,
  },
  cardSubtitle: {
    color: partnerTheme.textMuted,
    fontSize: 13,
    lineHeight: 20,
    marginTop: -4,
    marginBottom: 6,
  },
  editorIntro: {
    backgroundColor: partnerTheme.surfaceMuted,
    borderColor: partnerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    marginBottom: 12,
    padding: 14,
  },
  editorIntroTitle: {
    color: partnerTheme.text,
    fontSize: 15,
    fontWeight: '800',
  },
  editorIntroCopy: {
    color: partnerTheme.textMuted,
    fontSize: 13,
    lineHeight: 20,
    marginTop: 6,
  },
  fieldGroup: {
    marginTop: 10,
  },
  fieldLabel: {
    color: partnerTheme.text,
    fontSize: 14,
    fontWeight: '800',
  },
  fieldHint: {
    color: partnerTheme.textMuted,
    fontSize: 12,
    lineHeight: 18,
    marginTop: 4,
  },
  categoryPickerRow: {
    paddingRight: 12,
    paddingTop: 8,
  },
  categoryPickerChip: {
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET,
    backgroundColor: partnerTheme.surfaceMuted,
    borderColor: partnerTheme.border,
    borderRadius: radius.pill,
    borderWidth: 1,
    marginRight: 8,
    paddingHorizontal: 13,
    paddingVertical: 10,
  },
  categoryPickerChipActive: {
    backgroundColor: partnerTheme.accent,
    borderColor: partnerTheme.accent,
  },
  categoryPickerChipText: {
    color: partnerTheme.text,
    fontSize: 12,
    fontWeight: '800',
  },
  categoryPickerChipTextActive: {
    color: partnerTheme.textOnBrand,
    fontSize: 12,
    fontWeight: '800',
  },
  input: {
    backgroundColor: partnerTheme.surfaceMuted,
    borderColor: partnerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    color: partnerTheme.text,
    fontSize: 14,
    marginTop: 8,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  photoPreview: {
    aspectRatio: 4 / 3,
    backgroundColor: partnerTheme.surfaceMuted,
    borderRadius: radius.lg,
    marginTop: 8,
    maxWidth: 320,
    width: '100%',
  },
  photoActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 8,
  },
  photoButton: {
    alignItems: 'center',
    backgroundColor: partnerTheme.accentSoft,
    borderRadius: radius.lg,
    flexGrow: 1,
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  photoButtonText: {
    color: partnerTheme.accentStrong,
    fontSize: 14,
    fontWeight: '800',
  },
  textArea: {
    minHeight: 96,
    textAlignVertical: 'top',
  },
  toggleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 14,
  },
  toggleCopy: {
    flex: 1,
    paddingRight: 16,
  },
  toggleLabel: {
    color: partnerTheme.text,
    fontSize: 14,
    fontWeight: '700',
  },
  toggleHint: {
    color: partnerTheme.textMuted,
    fontSize: 12,
    lineHeight: 18,
    marginTop: 4,
  },
  actionRow: {
    gap: 10,
    marginTop: 16,
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: partnerTheme.accent,
    borderRadius: radius.lg,
    paddingVertical: 14,
  },
  primaryButtonDisabled: {
    opacity: 0.55,
  },
  primaryButtonText: {
    color: partnerTheme.textOnBrand,
    fontSize: 15,
    fontWeight: '800',
  },
  secondaryButton: {
    alignItems: 'center',
    backgroundColor: partnerTheme.surfaceMuted,
    borderRadius: radius.lg,
    paddingVertical: 14,
  },
  secondaryButtonText: {
    color: partnerTheme.accentStrong,
    fontSize: 14,
    fontWeight: '800',
  },
  emptyCopy: {
    color: partnerTheme.textMuted,
    fontSize: 14,
    lineHeight: 21,
  },
  emptyPanel: {
    backgroundColor: partnerTheme.surfaceMuted,
    borderColor: partnerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    marginTop: 12,
    padding: 16,
  },
  emptyPanelTitle: {
    color: partnerTheme.text,
    fontSize: 15,
    fontWeight: '800',
    marginBottom: 6,
  },
  categoryBlock: {
    borderTopColor: partnerTheme.border,
    borderTopWidth: 1,
    marginTop: 14,
    paddingTop: 14,
  },
  categoryHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  categoryTitle: {
    color: partnerTheme.text,
    fontSize: 16,
    fontWeight: '800',
  },
  categoryCountPill: {
    backgroundColor: partnerTheme.accentSoft,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  categoryCountText: {
    color: partnerTheme.accentStrong,
    fontSize: 11,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  itemRow: {
    borderColor: partnerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    marginTop: 12,
    padding: 14,
  },
  // Sold out: a shaded row with a dashed edge so it reads as "off" at a glance
  // down a long menu. The remaining text keeps text.primary / text.secondary
  // on surface.muted (both AA) rather than an opacity dim.
  itemRowSoldOut: {
    backgroundColor: partnerTheme.surfaceMuted,
    borderStyle: 'dashed',
  },
  soldOutRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 8,
  },
  soldOutBadge: {
    backgroundColor: partnerTheme.hero,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  soldOutBadgeText: {
    color: partnerTheme.textOnHero,
    fontSize: 11,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  soldOutResume: {
    color: partnerTheme.text,
    fontSize: 12,
    fontWeight: '700',
  },
  itemNameSoldOut: {
    color: partnerTheme.textMuted,
  },
  itemMeta: {
    flex: 1,
  },
  itemName: {
    color: partnerTheme.text,
    fontSize: 15,
    fontWeight: '800',
  },
  itemInfo: {
    color: partnerTheme.textSoft,
    fontSize: 13,
    marginTop: 4,
  },
  itemDescription: {
    color: partnerTheme.textMuted,
    fontSize: 13,
    lineHeight: 19,
    marginTop: 6,
  },
  itemActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 12,
  },
  inlineAction: {
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET,
    backgroundColor: partnerTheme.accentSoft,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  inlineActionText: {
    color: partnerTheme.accentStrong,
    fontSize: 13,
    fontWeight: '800',
  },
  inlineDanger: {
    backgroundColor: partnerTheme.dangerSoft,
  },
  inlineDangerText: {
    color: partnerTheme.dangerText,
  },
  // "Sold out" (item currently available, tap marks it unavailable): a
  // neutral warning tone, since this is a normal kitchen action, not an
  // error. "Back in stock" (item currently unavailable, tap restores it):
  // the accent tone, matching the primary action styling elsewhere.
  inlineAvailabilityOff: {
    backgroundColor: partnerTheme.warningSoft,
  },
  inlineAvailabilityOffText: {
    color: partnerTheme.warningText,
  },
  inlineAvailabilityOn: {
    backgroundColor: partnerTheme.accentSoft,
  },
  inlineAvailabilityOnText: {
    color: partnerTheme.accentStrong,
  },
});
