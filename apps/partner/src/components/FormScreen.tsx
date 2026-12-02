import { forwardRef } from 'react';
import type { ScrollView, ScrollViewProps } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

/**
 * The scroll container every partner screen with a text field uses.
 *
 * WHY THIS EXISTS, AND WHY IT IS NOT A PLAIN ScrollView.
 *
 * `android/gradle.properties` sets `edgeToEdgeEnabled=true` and the app targets
 * SDK 36, where edge-to-edge is mandatory. Under edge-to-edge Android stops
 * honouring `windowSoftInputMode="adjustResize"`: the window keeps its full
 * height when the keyboard opens, so a ScrollView never becomes scrollable and
 * the IME simply covers whatever is underneath it. React Native's
 * `KeyboardAvoidingView` is no help either — it works from keyboard-height
 * events and has no window resize to react to, which is why the one on the
 * register screen was written as `Platform.OS === 'ios' ? 'padding' : undefined`
 * and did nothing at all on the only platform we actually ship.
 *
 * `KeyboardAwareScrollView` reads the IME inset itself, which is the thing
 * edge-to-edge took away, and scrolls the focused input into view rather than
 * only making room below it.
 *
 * Use this instead of ScrollView on ANY screen that contains a TextInput. It is
 * a drop-in: every ScrollView prop passes through, and the two defaults below
 * can be overridden per screen.
 *
 * It works by appending a spacer view that grows with the keyboard and then
 * scrolling the focused input above it, so the auth screens' `flexGrow: 1` +
 * `justifyContent: 'center'` content container is fine as it is: once the spacer
 * has height the content no longer has slack to be centred in, so it rides up
 * and the field clears the keyboard. Nothing in those stylesheets needs changing.
 *
 * See docs/superpowers/specs/2026-12-01-partner-onboarding-friction-design.md.
 */

/** Gap left between the focused field's caret and the top of the keyboard. */
export const FORM_SCREEN_BOTTOM_OFFSET = 24;

const FormScreen = forwardRef<ScrollView, ScrollViewProps & { bottomOffset?: number }>(function FormScreen(
  props,
  ref,
) {
  return (
    <KeyboardAwareScrollView
      ref={ref}
      bottomOffset={FORM_SCREEN_BOTTOM_OFFSET}
      // Without this, the first tap after a keyboard opens only dismisses it, so
      // every button under a filled-in form needs pressing twice.
      keyboardShouldPersistTaps="handled"
      {...props}
    />
  );
});

export default FormScreen;
