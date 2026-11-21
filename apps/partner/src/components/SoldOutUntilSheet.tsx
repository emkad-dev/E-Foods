import { useEffect, useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { MIN_TAP_TARGET, overlay, radius } from '@feasty/design-system';

import {
  PICKABLE_MINUTES,
  buildSoldOutUntilPresets,
  formatBackAtLabel,
  getPickableHours,
  resolvePickedSoldOutTime,
  type PickedSoldOutDay,
} from '../../../../packages/domain/src/menuItemAvailability';
import { partnerTheme } from '../theme/palette';

type SoldOutUntilSheetProps = {
  /** The meal being marked sold out; null keeps the sheet closed. */
  itemName: string | null;
  onClose: () => void;
  /** null = until turned back on (manual); an ISO time = comes back on its own then. */
  onChoose: (unavailableUntil: string | null) => void;
};

const pad2 = (value: number) => String(value).padStart(2, '0');

/**
 * "Sold out for how long?" — the choices behind the partner Menu's Sold out
 * button. An in-app Modal, not Alert: react-native-web's Alert is an empty
 * function, so on partner.feasty.com.ng an Alert-based picker would do
 * nothing at all. animationType "none" for the same reason ConfirmDialog
 * gives (react-native-web only arms the dialog role and focus trap on show).
 *
 * Times are Lagos time; the server re-validates whatever is sent (future, at
 * most 7 days ahead).
 */
export default function SoldOutUntilSheet({ itemName, onClose, onChoose }: SoldOutUntilSheetProps) {
  const { width } = useWindowDimensions();
  const visible = itemName !== null;
  // Frozen at open, so the "Back at 14:00" lines do not drift while the sheet
  // is up and match what is sent.
  const [openedAt, setOpenedAt] = useState(() => new Date());
  const [picking, setPicking] = useState(false);
  const [day, setDay] = useState<PickedSoldOutDay>('today');
  const [hour, setHour] = useState<number | null>(null);
  const [minute, setMinute] = useState<number>(0);

  useEffect(() => {
    if (visible) {
      const now = new Date();
      setOpenedAt(now);
      setPicking(false);
      setDay(getPickableHours('today', now).length > 0 ? 'today' : 'tomorrow');
      setHour(null);
      setMinute(0);
    }
  }, [visible]);

  const presets = useMemo(() => buildSoldOutUntilPresets(openedAt), [openedAt]);
  const todayHours = useMemo(() => getPickableHours('today', openedAt), [openedAt]);
  const hours = day === 'today' ? todayHours : getPickableHours('tomorrow', openedAt);
  const picked = hour === null ? null : resolvePickedSoldOutTime(day, hour, minute, new Date());

  if (!visible) {
    return null;
  }

  const wide = width >= 640;

  return (
    <Modal animationType="none" onRequestClose={onClose} transparent visible>
      <View style={[styles.root, wide ? styles.rootWide : null]}>
        <Pressable
          accessible={false}
          aria-hidden
          focusable={false}
          importantForAccessibility="no"
          onPress={onClose}
          style={StyleSheet.absoluteFill}
          tabIndex={-1}
        />
        <View aria-label={`Mark ${itemName} sold out`} aria-modal role="dialog" style={[styles.card, wide ? styles.cardWide : null]}>
          <ScrollView contentContainerStyle={styles.cardContent} style={styles.scroll}>
            <Text style={styles.title}>Mark &ldquo;{itemName}&rdquo; sold out</Text>
            <Text style={styles.subtitle}>For how long? Customers see it greyed out until then.</Text>

            {presets.map((preset) => (
              <Pressable
                key={preset.id}
                onPress={() => onChoose(preset.unavailableUntil)}
                role="button"
                style={({ pressed }) => [styles.option, pressed ? styles.optionPressed : null]}
              >
                <Text style={styles.optionLabel}>{preset.label}</Text>
                <Text style={styles.optionDetail}>{preset.detail}</Text>
              </Pressable>
            ))}

            <Pressable
              accessibilityState={{ expanded: picking }}
              onPress={() => setPicking((current) => !current)}
              role="button"
              style={({ pressed }) => [styles.option, picking ? styles.optionActive : null, pressed ? styles.optionPressed : null]}
            >
              <Text style={styles.optionLabel}>Pick a time</Text>
              <Text style={styles.optionDetail}>Today or tomorrow, Lagos time</Text>
            </Pressable>

            {picking ? (
              <View style={styles.picker}>
                <View style={styles.segmentRow}>
                  {(['today', 'tomorrow'] as const).map((option) => {
                    const active = day === option;
                    const unavailable = option === 'today' && todayHours.length === 0;
                    return (
                      <Pressable
                        key={option}
                        accessibilityState={{ selected: active, disabled: unavailable }}
                        disabled={unavailable}
                        onPress={() => {
                          setDay(option);
                          setHour(null);
                        }}
                        role="button"
                        style={[styles.segment, active ? styles.segmentActive : null, unavailable ? styles.segmentDisabled : null]}
                      >
                        <Text style={active ? styles.segmentTextActive : styles.segmentText}>
                          {option === 'today' ? 'Today' : 'Tomorrow'}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                <Text style={styles.pickerLabel}>Hour</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
                  {hours.map((option) => {
                    const active = hour === option;
                    return (
                      <Pressable
                        key={option}
                        accessibilityState={{ selected: active }}
                        onPress={() => setHour(option)}
                        role="button"
                        style={[styles.chip, active ? styles.chipActive : null]}
                      >
                        <Text style={active ? styles.chipTextActive : styles.chipText}>{pad2(option)}</Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>

                <Text style={styles.pickerLabel}>Minutes</Text>
                <View style={styles.chipRow}>
                  {PICKABLE_MINUTES.map((option) => {
                    const active = minute === option;
                    return (
                      <Pressable
                        key={option}
                        accessibilityState={{ selected: active }}
                        onPress={() => setMinute(option)}
                        role="button"
                        style={[styles.chip, active ? styles.chipActive : null]}
                      >
                        <Text style={active ? styles.chipTextActive : styles.chipText}>:{pad2(option)}</Text>
                      </Pressable>
                    );
                  })}
                </View>

                {picked && !picked.ok ? <Text style={styles.errorText}>{picked.error}</Text> : null}

                <Pressable
                  accessibilityState={{ disabled: !picked?.ok }}
                  disabled={!picked?.ok}
                  onPress={() => {
                    if (picked?.ok) {
                      onChoose(picked.until.toISOString());
                    }
                  }}
                  role="button"
                  style={[styles.confirmButton, !picked?.ok ? styles.confirmButtonDisabled : null]}
                >
                  <Text style={styles.confirmButtonText}>
                    {picked?.ok ? `Sold out · ${formatBackAtLabel(picked.until).toLowerCase()}` : 'Choose an hour'}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            <Pressable onPress={onClose} role="button" style={styles.cancelButton}>
              <Text style={styles.cancelButtonText}>Cancel</Text>
            </Pressable>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    backgroundColor: overlay.scrim,
    flex: 1,
    justifyContent: 'flex-end',
  },
  rootWide: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    backgroundColor: partnerTheme.surface,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    maxHeight: '90%',
    width: '100%',
  },
  cardWide: {
    borderRadius: radius.xl,
    maxWidth: 460,
  },
  scroll: {
    flexGrow: 0,
  },
  cardContent: {
    gap: 8,
    padding: 18,
    paddingBottom: 24,
  },
  title: {
    color: partnerTheme.text,
    fontSize: 18,
    fontWeight: '800',
  },
  subtitle: {
    color: partnerTheme.textMuted,
    fontSize: 13,
    lineHeight: 19,
    marginBottom: 4,
  },
  option: {
    backgroundColor: partnerTheme.surfaceMuted,
    borderColor: partnerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET + 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  optionActive: {
    borderColor: partnerTheme.accent,
  },
  optionPressed: {
    opacity: 0.8,
  },
  optionLabel: {
    color: partnerTheme.text,
    fontSize: 15,
    fontWeight: '800',
  },
  optionDetail: {
    color: partnerTheme.textMuted,
    fontSize: 12,
    marginTop: 2,
  },
  picker: {
    borderColor: partnerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    gap: 8,
    padding: 12,
  },
  segmentRow: {
    flexDirection: 'row',
    gap: 8,
  },
  segment: {
    alignItems: 'center',
    backgroundColor: partnerTheme.surfaceMuted,
    borderRadius: radius.md,
    flex: 1,
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET,
  },
  segmentActive: {
    backgroundColor: partnerTheme.accent,
  },
  segmentDisabled: {
    opacity: 0.5,
  },
  segmentText: {
    color: partnerTheme.text,
    fontSize: 14,
    fontWeight: '700',
  },
  segmentTextActive: {
    color: partnerTheme.textOnBrand,
    fontSize: 14,
    fontWeight: '800',
  },
  pickerLabel: {
    color: partnerTheme.text,
    fontSize: 12,
    fontWeight: '800',
    marginTop: 4,
    textTransform: 'uppercase',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'nowrap',
    gap: 8,
  },
  chip: {
    alignItems: 'center',
    backgroundColor: partnerTheme.surfaceMuted,
    borderColor: partnerTheme.border,
    borderRadius: radius.pill,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET,
    minWidth: MIN_TAP_TARGET,
    paddingHorizontal: 12,
  },
  chipActive: {
    backgroundColor: partnerTheme.accent,
    borderColor: partnerTheme.accent,
  },
  chipText: {
    color: partnerTheme.text,
    fontSize: 14,
    fontWeight: '700',
  },
  chipTextActive: {
    color: partnerTheme.textOnBrand,
    fontSize: 14,
    fontWeight: '800',
  },
  errorText: {
    color: partnerTheme.dangerText,
    fontSize: 13,
  },
  confirmButton: {
    alignItems: 'center',
    backgroundColor: partnerTheme.accent,
    borderRadius: radius.lg,
    justifyContent: 'center',
    minHeight: MIN_TAP_TARGET,
    paddingHorizontal: 14,
  },
  confirmButtonDisabled: {
    opacity: 0.55,
  },
  confirmButtonText: {
    color: partnerTheme.textOnBrand,
    fontSize: 15,
    fontWeight: '800',
  },
  cancelButton: {
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
    minHeight: MIN_TAP_TARGET,
  },
  cancelButtonText: {
    color: partnerTheme.accentStrong,
    fontSize: 15,
    fontWeight: '800',
  },
});
