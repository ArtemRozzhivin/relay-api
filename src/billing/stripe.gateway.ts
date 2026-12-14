import Stripe from 'stripe';

/** The injection token for the {@link StripeGateway}, `null` while billing is off. */
export const STRIPE_GATEWAY = Symbol('STRIPE_GATEWAY');

/**
 * How long a request waits for Stripe. Short: two of them wait inside a
 * transaction holding the account's lock (TECH_SPEC §7.8).
 */
export const STRIPE_REQUEST_TIMEOUT_MS = 5_000;

/**
 * The timeout of a transaction that makes one Stripe request: twice the
 * request's, since Prisma's default of 5 s for the whole transaction would cut
 * a slow request off.
 */
export const STRIPE_TRANSACTION_TIMEOUT_MS = 2 * STRIPE_REQUEST_TIMEOUT_MS;

/** What {@link StripeGateway.createCustomer} makes a customer from. */
export interface CustomerInput {
  userId: string;
  email: string;
}

/** What {@link StripeGateway.createCheckoutSession} makes a page from. */
export interface CheckoutInput {
  customerId: string;
  priceId: string;
  userId: string;
  successUrl: string;
  cancelUrl: string;
}

/** What {@link StripeGateway.createPortalSession} makes a page from. */
export interface PortalInput {
  customerId: string;
  returnUrl: string;
}

/** A customer's subscription, as the sync reads it (BILLING_SPEC B4.4). */
export interface StripeSubscription {
  id: string;
  /** Stripe's: `active`, `past_due`, `canceled`, … */
  status: string;
  /** The prices its items are for: Pro is `STRIPE_PRICE_PRO` among them. */
  priceIds: string[];
  createdAt: Date;
  /** The end of the period paid for: its items' latest. */
  currentPeriodEnd: Date | null;
  /** It ends at a date set for it rather than renewing. */
  cancelAtPeriodEnd: boolean;
}

/**
 * Every call Relay makes to Stripe (BILLING_SPEC B9). Few, and behind this
 * interface, so the tests stand a fake in for Stripe and never need an
 * account.
 */
export interface StripeGateway {
  /**
   * Makes the account's customer. Idempotent for a day on the account's id,
   * so a request repeated after a timeout makes no second customer.
   *
   * @returns the customer's id, `cus_…`.
   */
  createCustomer(input: CustomerInput): Promise<string>;

  /** @returns the URL of a Checkout page subscribing the customer to `priceId`. */
  createCheckoutSession(input: CheckoutInput): Promise<string>;

  /** @returns the URL of a Customer Portal page for the customer. */
  createPortalSession(input: PortalInput): Promise<string>;

  /** @returns every subscription the customer has, ended ones included. */
  listSubscriptions(customerId: string): Promise<StripeSubscription[]>;
}

/** The {@link StripeGateway} that calls Stripe, through its SDK. */
export class StripeSdkGateway implements StripeGateway {
  private readonly stripe: Stripe;

  /**
   * @param httpClient what the SDK sends requests through; a test's, to see
   * what would be sent. Stripe's own when omitted.
   */
  constructor(secretKey: string, httpClient?: Stripe.HttpClient) {
    this.stripe = new Stripe(secretKey, {
      // No retries of the SDK's own: the caller's retry is the retry, and a
      // retry inside the account's lock would hold it twice as long.
      timeout: STRIPE_REQUEST_TIMEOUT_MS,
      maxNetworkRetries: 0,
      ...(httpClient === undefined ? {} : { httpClient }),
    });
  }

  async createCustomer({ userId, email }: CustomerInput) {
    const customer = await this.stripe.customers.create(
      { email, metadata: { userId } },
      { idempotencyKey: `relay-customer:${userId}` },
    );

    return customer.id;
  }

  async createCheckoutSession(input: CheckoutInput) {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: input.customerId,
      line_items: [{ price: input.priceId, quantity: 1 }],
      client_reference_id: input.userId,
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    });

    // Null only for an embedded or custom UI, which this never asks for.
    if (session.url === null) {
      throw new Error(`Checkout session ${session.id} has no URL`);
    }

    return session.url;
  }

  async createPortalSession(input: PortalInput) {
    const session = await this.stripe.billingPortal.sessions.create({
      customer: input.customerId,
      return_url: input.returnUrl,
    });

    return session.url;
  }

  async listSubscriptions(customerId: string) {
    // One page of Stripe's largest size. A customer has one subscription,
    // two if they paid in two tabs (B4.1): never a hundred.
    const { data } = await this.stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 100,
    });

    return data.map((subscription): StripeSubscription => ({
      id: subscription.id,
      status: subscription.status,
      priceIds: subscription.items.data.map((item) => item.price.id),
      createdAt: new Date(subscription.created * 1000),
      currentPeriodEnd: latestPeriodEnd(subscription),
      // Either says it ends rather than renews: the flag, or a date set for
      // the end, which is how the Portal may record a cancellation.
      cancelAtPeriodEnd:
        subscription.cancel_at_period_end || subscription.cancel_at !== null,
    }));
  }
}

// Since API version 2025-03-31 the period is each item's, not the
// subscription's.
const latestPeriodEnd = (subscription: Stripe.Subscription) => {
  const ends = subscription.items.data.map((item) => item.current_period_end);

  return ends.length === 0 ? null : new Date(Math.max(...ends) * 1000);
};
