import type { Plan } from '../generated/prisma/enums.js';

/** What a plan lets one account do (BILLING_SPEC B2). */
export interface PlanLimits {
  /** Products sent to the model in a calendar month (UTC). */
  readonly aiProductsPerMonth: number;
  /** Products the store holds. */
  readonly products: number;
  /** API keys switched on: neither revoked nor disabled. */
  readonly apiKeys: number;
}

/**
 * The plans' limits. Code, not configuration: they are what a plan sells, and a
 * test asserts them.
 *
 * Pro's store is the most any store may hold (D32), for reasons no plan
 * changes: products are what the bucket's never-expiring `products/` folder
 * holds images of, about 1.2 MB each at worst, and what a pipeline makes
 * batches from, at most 250 AI batches, about twelve minutes of the AI queue.
 * Stripe runs in test mode, so Pro is anyone's for a test card.
 */
export const PLAN_LIMITS: Readonly<Record<Plan, PlanLimits>> = {
  FREE: { aiProductsPerMonth: 100, products: 500, apiKeys: 1 },
  PRO: { aiProductsPerMonth: 5000, products: 5000, apiKeys: 5 },
};

/** How a plan is named to a seller, in a message about its limits. */
export const PLAN_NAMES: Readonly<Record<Plan, string>> = {
  FREE: 'Free',
  PRO: 'Pro',
};
