import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import Stripe from 'stripe';
import { vi } from 'vitest';
import {
  StripeCustomerMissingError,
  type CheckoutInput,
  type CustomerInput,
  type PortalInput,
  type StripeGateway,
  type StripeSubscription,
} from '../../src/billing/stripe.gateway.js';

export const PRO_PRICE = 'price_test_pro';
export const WEBHOOK_SECRET = 'whsec_test_relay';
export const RETURN_URL = 'http://localhost:3001/settings/billing';

/**
 * Turns billing on for the process, as a server with Stripe set up has it.
 * A key only so the configuration reads billing as on: a {@link FakeStripe}
 * answers in Stripe's place. Undo with `vi.unstubAllEnvs()`.
 */
export const stubBillingEnv = () => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_not_a_real_key');
  vi.stubEnv('STRIPE_PRICE_PRO', PRO_PRICE);
  vi.stubEnv('BILLING_RETURN_URL', RETURN_URL);
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', WEBHOOK_SECRET);
};

/** A subscription as Stripe lists it: Pro, active, made now, unless told otherwise. */
export const subscription = (
  overrides: Partial<StripeSubscription> = {},
): StripeSubscription => ({
  id: `sub_test_${randomUUID()}`,
  status: 'active',
  priceIds: [PRO_PRICE],
  createdAt: new Date(),
  currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
  cancelAtPeriodEnd: false,
  ...overrides,
});

/**
 * A Stripe event about `customerId`, its payload saying whatever `object`
 * says: the sync must not believe it.
 */
export const stripeEvent = (
  type: string,
  customerId: string,
  object: Record<string, unknown> = {},
) => ({
  id: `evt_test_${randomUUID()}`,
  object: 'event',
  type,
  created: Math.floor(Date.now() / 1000),
  data: { object: { customer: customerId, ...object } },
});

/**
 * A delivery of `event`, signed by Stripe's own SDK, offline: the
 * verification tested is the one that ships (BILLING_SPEC B9).
 *
 * @param options.payload the bytes to sign, when not `event` as compact JSON.
 * @param options.timestamp when it was signed, in Unix seconds; now if unset.
 */
export const signed = (
  event: object,
  options: { payload?: string; secret?: string; timestamp?: number } = {},
) => {
  const payload = options.payload ?? JSON.stringify(event);

  return {
    payload,
    signature: Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: options.secret ?? WEBHOOK_SECRET,
      ...(options.timestamp === undefined
        ? {}
        : { timestamp: options.timestamp }),
    }),
  };
};

/**
 * Stripe as the billing tests see it (BILLING_SPEC B9): it records what it
 * was asked and answers with made-up ids and links, and each customer's
 * subscriptions are whatever a test sets.
 */
export class FakeStripe implements StripeGateway {
  readonly customers: ({ id: string } & CustomerInput)[] = [];
  readonly checkouts: CheckoutInput[] = [];
  readonly portals: PortalInput[] = [];

  /** Each customer's subscriptions, as Stripe would list them. */
  readonly subscriptions = new Map<string, StripeSubscription[]>();

  /**
   * The customers listed, in order: one per sync that reached Stripe, and
   * one per checkout of an account that has a customer.
   */
  readonly listed: string[] = [];

  /** How long making a customer takes, for a test of two requests at once. */
  customerDelayMs = 0;

  /** How long a listing takes to come back, for a test of two syncs at once. */
  listDelayMs = 0;

  /** Set: listing fails with it, as when Stripe cannot be reached. */
  listError: Error | null = null;

  /**
   * Customers Stripe no longer has, as after the sandbox's test data was
   * deleted: a request naming one fails as the gateway reports Stripe's
   * answer.
   */
  readonly deleted = new Set<string>();

  /**
   * What a request naming a deleted customer fails with. Replaced by
   * {@link startAppWithStripe} with the app's own copy of the class: the
   * app's modules are loaded afresh, and `instanceof` tells the copies apart.
   */
  missingCustomer = (customerId: string): Error =>
    new StripeCustomerMissingError(customerId);

  async createCustomer(input: CustomerInput) {
    await sleep(this.customerDelayMs);

    const id = `cus_test_${randomUUID()}`;

    this.customers.push({ id, ...input });

    return id;
  }

  async createCheckoutSession(input: CheckoutInput) {
    this.refuseDeleted(input.customerId);
    this.checkouts.push(input);

    return `https://checkout.stripe.test/c/${input.customerId}`;
  }

  async createPortalSession(input: PortalInput) {
    this.refuseDeleted(input.customerId);
    this.portals.push(input);

    return `https://billing.stripe.test/p/${input.customerId}`;
  }

  async listSubscriptions(customerId: string) {
    this.listed.push(customerId);
    this.refuseDeleted(customerId);

    if (this.listError !== null) {
      throw this.listError;
    }

    // Read when asked and answered after the delay: a slow answer is an old
    // one, as a real request's is.
    const answer = structuredClone(this.subscriptions.get(customerId) ?? []);

    await sleep(this.listDelayMs);

    return answer;
  }

  private refuseDeleted(customerId: string) {
    if (this.deleted.has(customerId)) {
      throw this.missingCustomer(customerId);
    }
  }

  /** How many times Stripe was asked for `customerId`'s subscriptions. */
  listings(customerId: string) {
    return this.listed.filter((listed) => listed === customerId).length;
  }
}

/**
 * The API with billing on and `stripe` answering for Stripe.
 *
 * Loaded afresh, after {@link stubBillingEnv}: the configuration is read
 * once, as the app's module is first imported, which a test file's own
 * imports have usually done already.
 */
export const startAppWithStripe = async (stripe: FakeStripe) => {
  stubBillingEnv();
  vi.resetModules();

  const { startApp } = await import('./http.js');
  const { STRIPE_GATEWAY, StripeCustomerMissingError } =
    await import('../../src/billing/stripe.gateway.js');
  const { PrismaService } = await import('../../src/prisma/prisma.service.js');
  stripe.missingCustomer = (customerId) =>
    new StripeCustomerMissingError(customerId);

  const started = await startApp((builder) =>
    builder.overrideProvider(STRIPE_GATEWAY).useValue(stripe),
  );

  return { ...started, prisma: started.app.get(PrismaService) };
};
