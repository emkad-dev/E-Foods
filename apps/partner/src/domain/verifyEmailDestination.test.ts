/**
 * Run with: node --test --experimental-strip-types apps/partner/src/domain/verifyEmailDestination.test.ts
 *
 * These pin the one rule that makes partner signup a single run instead of two:
 * confirming the emailed code keeps the session and carries on, rather than
 * signing out and asking for the password again. If someone reintroduces the
 * sign-out, the first test here fails.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveVerifyEmailDestination } from './verifyEmailDestination.ts';

test('a confirmed code with a session carries on into the partner group', () => {
  assert.deepEqual(resolveVerifyEmailDestination({ hasSession: true }), {
    kind: 'continue',
    path: '/(partner)',
  });
});

test('the partner group root is the target, not the sign-in screen', () => {
  const destination = resolveVerifyEmailDestination({ hasSession: true });
  assert.equal(destination.kind, 'continue');
  assert.ok(!JSON.stringify(destination).includes('login'));
});

test('a redirectTo the flow started with wins over the group root', () => {
  assert.deepEqual(resolveVerifyEmailDestination({ hasSession: true, redirectTo: '/menu' }), {
    kind: 'continue',
    path: '/menu',
  });
});

test('no session falls back to sign-in and carries the confirmation', () => {
  assert.deepEqual(resolveVerifyEmailDestination({ hasSession: false }), {
    kind: 'sign-in',
    notice: 'email-confirmed',
    redirectTo: null,
  });
});

test('the sign-in fallback keeps a redirectTo so the partner still lands where they meant to', () => {
  assert.deepEqual(resolveVerifyEmailDestination({ hasSession: false, redirectTo: '/orders' }), {
    kind: 'sign-in',
    notice: 'email-confirmed',
    redirectTo: '/orders',
  });
});

test('an empty or whitespace redirectTo is treated as absent, not as a route', () => {
  assert.deepEqual(resolveVerifyEmailDestination({ hasSession: true, redirectTo: '   ' }), {
    kind: 'continue',
    path: '/(partner)',
  });
  assert.deepEqual(resolveVerifyEmailDestination({ hasSession: false, redirectTo: '' }), {
    kind: 'sign-in',
    notice: 'email-confirmed',
    redirectTo: null,
  });
});

test('a redirectTo is trimmed before it is used', () => {
  assert.deepEqual(resolveVerifyEmailDestination({ hasSession: true, redirectTo: '  /staff  ' }), {
    kind: 'continue',
    path: '/staff',
  });
});

test('null and undefined redirectTo behave the same', () => {
  assert.deepEqual(
    resolveVerifyEmailDestination({ hasSession: true, redirectTo: null }),
    resolveVerifyEmailDestination({ hasSession: true }),
  );
});
