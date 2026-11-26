/**
 * Run with: node --test --experimental-strip-types packages/domain/src/publishRejection.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  canRequestPublishReview,
  isAwaitingPublishReview,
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

test('the three hidden states are exclusive, and a live store is in none of them', () => {
  const rejection = { reason: 'Add a photo', rejectedAt: '2026-11-22T10:00:00.000Z' };
  const requestedAt = '2026-11-23T10:00:00.000Z';

  const states = {
    sentBack: { isPublished: false, publishRejection: rejection, publishRequestedAt: null },
    waiting: { isPublished: false, publishRejection: null, publishRequestedAt: requestedAt },
    neverAsked: { isPublished: false, publishRejection: null, publishRequestedAt: null },
    live: { isPublished: true, publishRejection: null, publishRequestedAt: requestedAt },
  };

  assert.deepEqual(
    Object.entries(states).map(([name, state]) => [
      name,
      [isSentBackToRestaurant(state), isAwaitingPublishReview(state), canRequestPublishReview(state)],
    ]),
    [
      ['sentBack', [true, false, false]],
      ['waiting', [false, true, false]],
      ['neverAsked', [false, false, true]],
      ['live', [false, false, false]],
    ]
  );
});

test('a rejection outranks an older request: the owner has something to do again', () => {
  const sentBackAfterAsking = {
    isPublished: false,
    publishRejection: { reason: 'Still missing photos', rejectedAt: '2026-11-24T10:00:00.000Z' },
    publishRequestedAt: '2026-11-23T10:00:00.000Z',
  };

  assert.equal(isSentBackToRestaurant(sentBackAfterAsking), true);
  assert.equal(isAwaitingPublishReview(sentBackAfterAsking), false);
  assert.equal(canRequestPublishReview(sentBackAfterAsking), false);
});

test('a blank or missing request stamp is not a pending review', () => {
  for (const publishRequestedAt of ['', '   ', null, undefined]) {
    const state = { isPublished: false, publishRejection: null, publishRequestedAt };
    assert.equal(isAwaitingPublishReview(state), false, JSON.stringify(publishRequestedAt));
    assert.equal(canRequestPublishReview(state), true, JSON.stringify(publishRequestedAt));
  }
});
