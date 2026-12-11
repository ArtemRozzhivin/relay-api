import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { lockAccount } from '../prisma/account-lock.js';
import type { ApiEnv } from '../config/env.schema.js';
import {
  AlreadySubscribedError,
  BillingDisabledError,
  NoSubscriptionError,
} from '../common/errors/app-error.js';
import { EntitlementsService } from './entitlements.service.js';
import { AI_PRODUCTS } from './ai-allowance.service.js';
import { monthOf } from './periods.js';
import { STRIPE_GATEWAY, type StripeGateway } from './stripe.gateway.js';

// The customer is made under the account's lock, with a request to Stripe
// inside the transaction: allowed twice the SDK's timeout, against Prisma's
// default of 5 s, which a slow Stripe would otherwise outlast.
const CUSTOMER_TRANSACTION_MS = 10_000;

/**
 * The account owner's side of billing, over HTTP (BILLING_SPEC B4.1, B4.2,
 * B7): what the account is on and has used, and the links to Stripe's pages
 * that change it. Nothing here grants a plan: only the sync does, from what
 * it fetched from Stripe (B3).
 */
@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    private readonly config: ConfigService<ApiEnv, true>,
    @Inject(STRIPE_GATEWAY) private readonly stripe: StripeGateway | null,
  ) {}

  /**
   * The account's plan, its subscription as last synced, its limits and what
   * it has used of them. Answers with billing off too, every account then on
   * the plan its row says.
   */
  async overview(userId: string, now = new Date()) {
    const { period, resetsAt } = monthOf(now);
    const { plan, ...limits } = await this.entitlements.limitsOf(userId);
    const [subscription, aiProducts, products, apiKeys] = await Promise.all([
      this.prisma.subscription.findUnique({
        where: { userId },
        select: {
          status: true,
          currentPeriodEnd: true,
          cancelAtPeriodEnd: true,
        },
      }),
      this.prisma.usageCounter.findUnique({
        where: {
          userId_period_metric: { userId, period, metric: AI_PRODUCTS },
        },
        select: { used: true },
      }),
      this.prisma.product.count({ where: { userId } }),
      this.prisma.apiKey.count({
        where: { userId, revokedAt: null, disabledAt: null },
      }),
    ]);

    return {
      plan,
      billingEnabled: this.stripe !== null,
      subscription,
      limits,
      usage: {
        aiProducts: aiProducts?.used ?? 0,
        aiResetsAt: resetsAt,
        products,
        apiKeys,
      },
    };
  }

  /**
   * A Checkout page subscribing the account to Pro (B4.1). Makes the
   * account's Stripe customer the first time, under the account's lock, so
   * two requests at once make one. Grants nothing: the account becomes Pro
   * when Stripe says so, through the webhook.
   *
   * @throws BillingDisabledError (503) while billing is off.
   * @throws AlreadySubscribedError (409) when the account is on Pro.
   */
  async checkout(userId: string) {
    const stripe = this.enabled();
    const customerId = await this.prisma.$transaction(
      async (tx) => {
        await lockAccount(tx, userId);

        if ((await this.entitlements.planOf(userId, tx)) === 'PRO') {
          throw new AlreadySubscribedError();
        }

        const user = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { email: true, stripeCustomerId: true },
        });

        if (user.stripeCustomerId !== null) {
          return user.stripeCustomerId;
        }

        const made = await stripe.createCustomer({ userId, email: user.email });

        await tx.user.update({
          where: { id: userId },
          data: { stripeCustomerId: made },
        });

        return made;
      },
      { timeout: CUSTOMER_TRANSACTION_MS },
    );

    const url = await stripe.createCheckoutSession({
      customerId,
      priceId: this.config.get('STRIPE_PRICE_PRO', { infer: true })!,
      userId,
      successUrl: this.returnUrl('checkout', 'success'),
      cancelUrl: this.returnUrl('checkout', 'cancelled'),
    });

    return { url };
  }

  /**
   * A Customer Portal page, where the owner cancels, changes the card and
   * reads invoices (B4.2).
   *
   * @throws BillingDisabledError (503) while billing is off.
   * @throws NoSubscriptionError (409) when the account never opened
   * Checkout, so Stripe has no customer to show.
   */
  async portal(userId: string) {
    const stripe = this.enabled();
    const { stripeCustomerId } = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { stripeCustomerId: true },
    });

    if (stripeCustomerId === null) {
      throw new NoSubscriptionError();
    }

    return {
      url: await stripe.createPortalSession({
        customerId: stripeCustomerId,
        returnUrl: this.returnUrl('portal', 'closed'),
      }),
    };
  }

  private enabled() {
    if (this.stripe === null) {
      throw new BillingDisabledError();
    }

    return this.stripe;
  }

  // The dashboard's page, saying which of Stripe's pages the seller is back
  // from and how it ended, so it knows whether to wait for the plan.
  private returnUrl(from: 'checkout' | 'portal', outcome: string) {
    const url = new URL(
      this.config.get('BILLING_RETURN_URL', { infer: true })!,
    );

    url.searchParams.set(from, outcome);

    return url.toString();
  }
}
