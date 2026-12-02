# Partner onboarding: stop asking for a login, stop hiding fields behind the keyboard

**Date:** 2026-12-01 · **Branch:** `feature/partner-onboarding-friction`

## Intent and why

We are about to push Badagry and Ojo kitchen owners at the partner signup funnel
(see `FEASTY-content/2026-11-29-own-your-spot/`). Two things in that funnel lose
people for no reason:

1. After typing the 6-digit email code, the partner is signed out and dropped on
   a sign-in screen. They have just proved who they are; being asked to log in
   reads as "start again".
2. On every form, the Android keyboard covers the field being typed into, and
   the screen will not scroll out from under it.

Both are friction, not features. Every vendor we lose here is one fewer kitchen
on the app, and supply is the binding constraint on the whole business right now.

## Goals

- A partner who confirms their email lands directly on the onboarding wizard,
  still signed in. No sign-in screen in that path.
- On every partner screen with a text field, the focused field is visible above
  the keyboard, and the screen scrolls.
- One shared component owns keyboard handling, so the next screen with a text
  field gets it without anyone remembering to.

## Non-goals

- The customer and dispatch apps. They have the same post-OTP sign-out and the
  same edge-to-edge keyboard problem, but the customer app is mid-review for its
  public release and will not be touched in this change.
- Redesigning the onboarding wizard's steps or fields. Same wizard, same
  five steps.
- Password recovery, session length, or anything else about auth.

## Anti-goals

- Shipping a keyboard fix that works on the devices we happen to test and breaks
  on the next Android version. The cause is understood; fix the cause.
- Letting someone reach the dashboard without a confirmed email. Confirming the
  code already produces a real, legitimate session; we are keeping that session,
  not minting a new privilege.

## Constraints

- `apps/partner/android/gradle.properties` has `edgeToEdgeEnabled=true` and the
  app targets SDK 36. Under edge-to-edge, Android no longer honours
  `windowSoftInputMode="adjustResize"`: the window does not shrink, so a
  `ScrollView` never becomes scrollable and `KeyboardAvoidingView` has nothing to
  work with. Turning edge-to-edge off is not available on Android 16.
- Partner is deliberately **multi-device** (`AuthContext`: `enforceSingleDevice:
  false`, no device claim), so keeping the OTP session skips nothing that
  sign-in does. Customer and dispatch are not; this reasoning does not transfer.
- Sessions already persist (`persistSession: true` in the shared client), so the
  post-OTP sign-out is the *only* place a verified partner is forced to log in.
- The partner app also ships as a web build (partner.feasty.com.ng). Whatever we
  add must degrade cleanly there.
- A new native dependency cannot reach existing installs over the air. The
  verify-email change is pure JS and can.

## Approaches considered

**A — `react-native-keyboard-controller` behind one shared `<FormScreen>`.**
Reads the IME inset directly, which is the thing edge-to-edge broke, and scrolls
the focused field into view. Costs a native dependency and therefore a new build.
**Chosen.**

**B — core React Native only.** `KeyboardAvoidingView` on every screen plus
removing the centring that leaves the auth screens unscrollable. No dependency,
pure JS, could ship as an OTA today. Rejected: it fights edge-to-edge with
keyboard-height events instead of insets, needs per-screen tuning, is jumpy on
Android and tends to regress on the next OS version.

**C — disable edge-to-edge.** Not available at targetSdk 36.

Owner picked A on 2026-12-01, having been told B was the OTA-capable option.

## What gets built

**1. `FormScreen` component** (`apps/partner/src/components/FormScreen.tsx`)
wrapping `KeyboardAwareScrollView`, with `KeyboardProvider` added at the partner
app root. It carries `keyboardShouldPersistTaps="handled"`, safe-area padding and
the extra bottom offset so the field clears the keyboard.

**2. Eleven screens swap their `ScrollView` for `FormScreen`**: the five auth
screens (`login`, `register`, `verify-email`, `forgot-password`,
`reset-password`), `join`, and the partner screens
`complete-restaurant-details`, `join-restaurant`, `menu`, `staff`,
`store-details`. `register.tsx`'s now-redundant `KeyboardAvoidingView` goes.

**3. The auth screens' centring stays.** This was going to be removed —
`flexGrow: 1, justifyContent: 'center'` normally leaves a screen with nothing to
scroll. Reading `KeyboardAwareScrollView`'s implementation changed the call: it
appends a spacer view that grows with the keyboard, inside the content
container. Once that spacer has height there is no slack left to centre in, so
the content rides up on its own and the screen scrolls. No stylesheet changes
were needed, and the screens look exactly as they did.

**4. `verify-email.tsx` keeps the session.** The
`supabase.auth.signOut({ scope: 'local' })` after a successful
`verifyEmailOtp` goes, and the `router.replace` targets the partner group instead
of `/(auth)/login`. `(partner)/_layout.tsx:261` already routes a signed-in
partner with no restaurant to `complete-restaurant-details`, so the wizard is
where they land. A `redirectTo` param, when present, still wins.

**5. The routing rule is extracted and tested.**
`src/domain/verifyEmailDestination.ts` holds "session ⇒ carry on, no session ⇒
finish at sign-in", with `verifyEmailDestination.test.ts` registered in
`test:node`. One of its cases fails if the sign-out is ever reintroduced.

## Decisions made while building

- `FormScreen` replaces each screen's outer `ScrollView` in place. Screens that
  already wrapped theirs in a `View` for an absolutely-positioned notice
  (`menu`, `staff`, `store-details`) keep that wrapper.
- Nested scrollers stay as plain `ScrollView`s: the bank list in
  `complete-restaurant-details` and the horizontal category strip in `menu`
  contain no text fields, and the bank search box is a direct child of the outer
  `FormScreen`, so the keyboard logic still reaches it.
- `bottomOffset` is 24. Still worth tuning on a real device.
- `react-native-reanimated@~4.1.1` and `react-native-worklets@0.5.1` were added
  to the partner app at the same versions the customer app already ships, which
  is also what supplies reanimated's babel plugin through `babel-preset-expo`.
  No babel config change was needed.
- The library ships its own web implementation, and the partner web build renders
  all three auth screens with no console errors, so no web shim was written.

## Left to the builder

- Tuning `bottomOffset` on a device.
- Whether the customer and dispatch apps eventually get `FormScreen` too. They
  have the same bug; they are deliberately out of scope here.

## Accepted cost

The partner never types their password during signup, so a mistyped one surfaces
at their next sign-in rather than immediately. Judged worth it: they can reset it,
and the alternative is losing them at the door.
