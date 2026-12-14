import { z } from 'zod';
import { Plan } from '../generated/prisma/enums.js';
import { count, instant } from '../docs/openapi-schemas.js';

export const billingView = z
  .object({
    plan: z.enum(Plan),
    billingEnabled: z
      .boolean()
      .describe(
        'Whether this server takes payments. Off, checkout and portal answer 503',
      ),
    subscription: z
      .object({
        status: z
          .string()
          .describe(
            "Stripe's status: active, trialing, past_due, canceled, unpaid…. Pro while active, trialing or past_due",
          ),
        currentPeriodEnd: instant
          .nullable()
          .describe('The end of the period paid for'),
        cancelAtPeriodEnd: z
          .boolean()
          .describe(
            "Ends rather than renews (Stripe's cancel_at_period_end or cancel_at). While the plan is Pro: Pro until currentPeriodEnd, then Free",
          ),
      })
      .strict()
      .nullable()
      .describe(
        'As Stripe last showed it; null for an account never subscribed',
      ),
    limits: z
      .object({
        aiProductsPerMonth: count,
        products: count,
        apiKeys: count,
      })
      .strict(),
    usage: z
      .object({
        aiProducts: count.describe('Products sent to the model this month'),
        aiResetsAt: instant.describe('00:00 UTC on the 1st of next month'),
        products: count.describe('Products in the store'),
        apiKeys: count.describe('Keys neither revoked nor switched off'),
      })
      .strict(),
  })
  .strict();

export const stripeLinkView = z
  .object({
    url: z.url().describe("A page of Stripe's to send the browser to"),
  })
  .strict();
