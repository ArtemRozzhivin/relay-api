import { describe, expect, it } from 'vitest';
import { PLAN_LIMITS } from './plans.js';

// What each plan sells (BILLING_SPEC B2). A change here is a change to what a
// seller pays for, so it has to be made on purpose, in this test as well.
describe('the plans', () => {
  it('give Free and Pro the limits the owner set', () => {
    expect(PLAN_LIMITS).toEqual({
      FREE: { aiProductsPerMonth: 100, products: 500, apiKeys: 1 },
      PRO: { aiProductsPerMonth: 5000, products: 5000, apiKeys: 5 },
    });
  });

  // D32: products are what the bucket keeps images of for ever, and what a
  // pipeline makes batches from. No plan may hold more than that bound.
  it('hold no store to more than the 5 000 products D32 bounds', () => {
    for (const { products } of Object.values(PLAN_LIMITS)) {
      expect(products).toBeLessThanOrEqual(5000);
    }
  });
});
