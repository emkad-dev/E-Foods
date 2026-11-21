/**
 * Run with: node --test --experimental-strip-types apps/customer/src/utils/mealSearch.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildMealSearchResults, getPopularMealCategories } from './mealSearch.ts';
import type { DiscoveryRestaurant } from './restaurantAvailability.ts';

const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const anHourAgo = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

const restaurant = (items: NonNullable<DiscoveryRestaurant['menu']>[number]['items']): DiscoveryRestaurant => ({
  id: 'r1',
  name: 'Mama Put',
  isPublished: true,
  menu: [{ category: 'Rice', items }],
});

test('meal search leaves out manual and timed sold-out meals, keeps expired windows', () => {
  const results = buildMealSearchResults(
    [
      restaurant([
        { id: 'a', name: 'Jollof Rice', price: 3000 },
        { id: 'b', name: 'Fried Rice', price: 3000, isAvailable: false },
        { id: 'c', name: 'Ofada Rice', price: 3000, unavailableUntil: inOneHour() },
        { id: 'd', name: 'Coconut Rice', price: 3000, unavailableUntil: anHourAgo() },
      ]),
    ],
    'rice',
    null
  );

  assert.deepEqual(
    results.map((result) => result.itemId).sort(),
    ['a', 'd']
  );
});

test('popular categories ignore a category whose meals are all sold out', () => {
  const categories = getPopularMealCategories([
    {
      id: 'r1',
      name: 'Mama Put',
      isPublished: true,
      menu: [
        { category: 'Rice', items: [{ id: 'a', name: 'Jollof Rice', price: 3000 }] },
        { category: 'Soups', items: [{ id: 'b', name: 'Egusi', price: 3000, unavailableUntil: inOneHour() }] },
      ],
    },
  ]);

  assert.deepEqual(categories, ['Rice']);
});
