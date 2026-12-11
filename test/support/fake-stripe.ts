import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { StripeGateway } from '../../src/billing/stripe.gateway.js';

type CheckoutInput = Parameters<StripeGateway['createCheckoutSession']>[0];
type PortalInput = Parameters<StripeGateway['createPortalSession']>[0];

/**
 * Stripe as the billing tests see it (BILLING_SPEC B9): it records what it
 * was asked and answers with made-up ids and links.
 */
export class FakeStripe implements StripeGateway {
  readonly customers: { id: string; userId: string; email: string }[] = [];
  readonly checkouts: CheckoutInput[] = [];
  readonly portals: PortalInput[] = [];

  /** How long making a customer takes, for a test of two requests at once. */
  customerDelayMs = 0;

  async createCustomer(input: { userId: string; email: string }) {
    await sleep(this.customerDelayMs);

    const id = `cus_test_${randomUUID()}`;

    this.customers.push({ id, ...input });

    return id;
  }

  async createCheckoutSession(input: CheckoutInput) {
    this.checkouts.push(input);

    return `https://checkout.stripe.test/c/${input.customerId}`;
  }

  async createPortalSession(input: PortalInput) {
    this.portals.push(input);

    return `https://billing.stripe.test/p/${input.customerId}`;
  }
}
