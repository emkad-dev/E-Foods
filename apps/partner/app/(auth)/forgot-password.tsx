import { Link, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, TouchableOpacity } from 'react-native';
import FormScreen from '../../src/components/FormScreen';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MIN_TAP_TARGET, radius } from '@feasty/design-system';
import { useAuth } from '../../src/contexts/AuthContext';
import { validateForgotPasswordForm } from '../../src/domain/authFormValidation';
import { useOtpCooldown } from '../../src/services/supabase/auth';
import type { PartnerSuccessNoticeKey } from '../../src/utils/successNotices';
import { partnerTheme } from '../../src/theme/palette';
import { SCREEN_TITLE_SIZE, SCREEN_TITLE_WEIGHT } from '../../src/theme/screenChrome';

export default function PartnerForgotPasswordScreen() {
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ redirectTo?: string | string[] }>();
  const router = useRouter();
  const { clearError, error, loading, resetPassword } = useAuth();
  const [email, setEmail] = useState('');
  const redirectTo = typeof params.redirectTo === 'string' ? params.redirectTo : undefined;
  // Held locally and rendered through the same slot as `AuthContext`'s error —
  // see the note in login.tsx.
  const [validationError, setValidationError] = useState<string | null>(null);
  const formError = validationError ?? error;
  // Each send costs a real email, so it is throttled. Keyed on the address in
  // the field above, so a different address is not held behind the previous
  // one's timer, and read from storage on mount so a reload -- the obvious way
  // to try to dodge a countdown -- keeps it.
  const sendCooldown = useOtpCooldown('recovery', email);

  const handleEmailChange = (value: string) => {
    if (error) {
      clearError();
    }

    setValidationError(null);
    setEmail(value);
  };

  const handleResetPassword = async () => {
    const invalid = validateForgotPasswordForm({ email });

    if (invalid) {
      setValidationError(invalid);
      return;
    }

    setValidationError(null);

    try {
      const trimmedEmail = email.trim();
      await resetPassword(trimmedEmail);
      // Recorded only here: a `resetPassword` that threw sent no email, so the
      // user must be able to try again at once.
      await sendCooldown.markSent();
      // Reset is OTP-only now, so the next step happens in the app rather than
      // in the inbox: go straight to the code form instead of back to sign-in.
      // `notice` is the keyed route-param mechanism (see utils/successNotices);
      // the address is data, not a notice key, so it rides as its own param —
      // that is what saves the partner retyping it on the next screen.
      const noticeKey: PartnerSuccessNoticeKey = 'reset-code-sent';
      router.replace({
        pathname: '/(auth)/reset-password',
        params: {
          notice: noticeKey,
          email: trimmedEmail,
          ...(redirectTo ? { redirectTo } : null),
        },
      } as never);
    } catch {
      // `resetPassword` already set `AuthContext`'s `error`, rendered above.
    }
  };

  return (
    <FormScreen
      style={styles.screen}
      contentContainerStyle={[styles.content, { paddingTop: insets.top + 28, paddingBottom: insets.bottom + 28 }]}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={styles.title}>Reset your partner password</Text>
      <Text style={styles.copy}>
        Enter your partner email and we will send you a 6-digit code to set a new password with.
      </Text>

      {formError ? (
        <Text accessibilityLiveRegion="assertive" role="alert" style={styles.errorText}>
          {formError}
        </Text>
      ) : null}

      <TextInput
        style={styles.input}
        placeholder="Partner email"
        placeholderTextColor={partnerTheme.textSoft}
        autoCapitalize="none"
        keyboardType="email-address"
        value={email}
        onChangeText={handleEmailChange}
        editable={!loading}
      />

      <TouchableOpacity
        style={[styles.button, sendCooldown.isCoolingDown ? styles.buttonDisabled : null]}
        onPress={handleResetPassword}
        // `isChecking` too: the stored timestamp is read asynchronously, and
        // until it comes back this control must not be pressable, or a reload
        // leaves a brief window where a send goes out mid-cooldown.
        disabled={loading || sendCooldown.isCoolingDown || sendCooldown.isChecking}
      >
        <Text style={styles.buttonText}>
          {loading
            ? 'Sending...'
            : sendCooldown.isCoolingDown
              ? `Send reset code in ${sendCooldown.label}`
              : 'Send reset code'}
        </Text>
      </TouchableOpacity>

      {/* `asChild` so this is a real box rather than a run of inline text. A
          bare <Link> renders as Text, which react-native-web gives
          `display: inline`, and CSS ignores min-height on an inline box -- so
          the obvious fix does nothing. This was the 14pt default line box:
          20pt, the only way back off this screen. */}
      <Link
        href={redirectTo ? { pathname: '/(auth)/login', params: { redirectTo } } : '/(auth)/login'}
        asChild
      >
        <Pressable style={styles.linkPressable}>
          <Text style={styles.link}>Back to sign in</Text>
        </Pressable>
      </Link>
    </FormScreen>
  );
}

const styles = StyleSheet.create({
  screen: {
    backgroundColor: partnerTheme.background,
    flex: 1,
  },
  content: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 24,
  },
  title: {
    color: partnerTheme.text,
    fontSize: SCREEN_TITLE_SIZE,
    fontWeight: SCREEN_TITLE_WEIGHT,
    marginBottom: 8,
  },
  copy: {
    color: partnerTheme.textMuted,
    fontSize: 16,
    marginBottom: 24,
  },
  errorText: {
    color: partnerTheme.dangerText,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 12,
  },
  input: {
    backgroundColor: partnerTheme.cream,
    borderColor: partnerTheme.border,
    borderRadius: radius.lg,
    borderWidth: 1,
    color: partnerTheme.text,
    fontSize: 15,
    minHeight: 54,
    paddingHorizontal: 16,
  },
  button: {
    alignItems: 'center',
    backgroundColor: partnerTheme.accent,
    borderRadius: radius.xl,
    marginTop: 18,
    paddingVertical: 16,
  },
  buttonDisabled: {
    opacity: 0.55,
  },
  buttonText: {
    color: partnerTheme.textOnBrand,
    fontSize: 15,
    fontWeight: '800',
  },
  // The spacing moved off the label and onto the box that now holds it, and
  // shrank from 16 to 4: a 44pt box that centres its label already contributes
  // about 12pt of air above it, so the old margin on top would have pushed the
  // link most of a thumb's width down the screen.
  linkPressable: {
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
    minHeight: MIN_TAP_TARGET,
  },
  link: {
    color: partnerTheme.accentStrong,
    textAlign: 'center',
  },
});
