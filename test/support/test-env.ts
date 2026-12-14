/**
 * What every test tier sets over whatever `.env` holds, so no test reaches a
 * paid service. Spread into each Vitest config's `env`; the processes the
 * assertion harness starts inherit it. Not the live tier's
 * (vitest.config.live.ts), which calls the real model on purpose.
 */
export const SAFE_TEST_ENV = {
  // No test pays for a request to a model.
  LLM_PROVIDER: 'fake',
  // The engine's tests run on MOCK and CHARGE, which only tests switch on.
  TEST_JOB_TYPES: 'true',
  // No test reaches Stripe: the tests of billing stand a fake in for it
  // (BILLING_SPEC B9).
  STRIPE_SECRET_KEY: '',
} as const;
