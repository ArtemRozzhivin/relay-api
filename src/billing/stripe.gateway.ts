import Stripe from 'stripe';

/** The injection token for the {@link StripeGateway}, `null` while billing is off. */
export const STRIPE_GATEWAY = Symbol('STRIPE_GATEWAY');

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
  createCustomer(input: { userId: string; email: string }): Promise<string>;

  /** @returns the URL of a Checkout page subscribing the customer to `priceId`. */
  createCheckoutSession(input: {
    customerId: string;
    priceId: string;
    userId: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<string>;

  /** @returns the URL of a Customer Portal page for the customer. */
  createPortalSession(input: {
    customerId: string;
    returnUrl: string;
  }): Promise<string>;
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
      // A request waits for Stripe inside a transaction holding the
      // account's lock (B4.4), so it may not wait long. No retries of the
      // SDK's own: the caller's retry is the retry.
      timeout: 5_000,
      maxNetworkRetries: 0,
      ...(httpClient === undefined ? {} : { httpClient }),
    });
  }

  async createCustomer({ userId, email }: { userId: string; email: string }) {
    const customer = await this.stripe.customers.create(
      { email, metadata: { userId } },
      { idempotencyKey: `relay-customer:${userId}` },
    );

    return customer.id;
  }

  async createCheckoutSession(input: {
    customerId: string;
    priceId: string;
    userId: string;
    successUrl: string;
    cancelUrl: string;
  }) {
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

  async createPortalSession(input: { customerId: string; returnUrl: string }) {
    const session = await this.stripe.billingPortal.sessions.create({
      customer: input.customerId,
      return_url: input.returnUrl,
    });

    return session.url;
  }
}
