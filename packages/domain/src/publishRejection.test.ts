/**
 * Run with: node --test --experimental-strip-types packages/domain/src/publishRejection.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  isSentBackToRestaurant,
  normalizePublishRejectionReason,
  toPublishRejection,
} from './publishRejection.ts';

test('normalizePublishRejectionReason trims and refuses blanks and non-strings', () => {
  assert.equal(normalizePublishRejectionReason('  Add a menu photo  '), 'Add a menu photo');
  assert.equal(normalizePublishRejectionReason('Line one\nLine two'), 'Line one\nLine two');
  assert.equal(normalizePublishRejectionReason('   '), null);
  assert.equal(normalizePublishRejectionReason(''), null);
  assert.equal(normalizePublishRejectionReason(undefined), null);
  assert.equal(normalizePublishRejectionReason(42), null);
});

test('toPublishRejection is open only while both the reason and the time are set', () => {
  assert.deepEqual(
    toPublishRejection({ publishRejectionReason: ' Fix the address ', publishRejectedAt: '2026-11-22T10:00:00.000Z' }),
    { reason: 'Fix the address', rejectedAt: '2026-11-22T10:00:00.000Z' }
  );
  assert.equal(toPublishRejection({ publishRejectionReason: 'Fix it', publishRejectedAt: null }), null);
  assert.equal(toPublishRejection({ publishRejectionReason: null, publishRejectedAt: '2026-11-22T10:00:00.000Z' }), null);
  assert.equal(toPublishRejection({ publishRejectionReason: '  ', publishRejectedAt: '2026-11-22T10:00:00.000Z' }), null);
  assert.equal(toPublishRejection(null), null);
  assert.equal(toPublishRejection(undefined), null);
});

test('isSentBackToRestaurant needs an unpublished restaurant with an open rejection', () => {
  const rejection = { reason: 'Add a photo', rejectedAt: '2026-11-22T10:00:00.000Z' };
  assert.equal(isSentBackToRestaurant({ isPublished: false, publishRejection: rejection }), true);
  assert.equal(isSentBackToRestaurant({ isPublished: null, publishRejection: rejection }), true);
  assert.equal(isSentBackToRestaurant({ isPublished: true, publishRejection: rejection }), false);
  assert.equal(isSentBackToRestaurant({ isPublished: false, publishRejection: null }), false);
  assert.equal(isSentBackToRestaurant({ isPublished: false }), false);
});
