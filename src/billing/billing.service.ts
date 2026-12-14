import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { lockAccount } from '../prisma/account-lock.js';
import {
  AlreadySubscribedError,
  BillingDisabledError,
  NoSubscriptionError,
} from '../common/errors/app-error.js';
import { EntitlementsService } from './entitlements.service.js';
import { AiAllowanceService } from './ai-allowance.service.js';
import { monthOf } from './periods.js';
import {
  STRIPE_TRANSACTION_TIMEOUT_MS,
  StripeCustomerMissingError,
} from './stripe.gateway.js';
import {
  BILLING_API_SETTINGS,
  type BillingApiSettings,
} from './billing-settings.js';
import { planOfSubscription } from './subscription-plan.js';

/**
 * The account owner's side of billing, over HTTP (BILLING_SPEC B4.1, B4.2,
 * B7): what the account is on and has used, and the links to Stripe's pages
 * that change it. Nothing here grants a plan: only the sync does, from what
 * it fetched from Stripe (B3).
 */
@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    private readonly allowance: AiAllowanceService,
    @Inject(BILLING_API_SETTINGS)
    private readonly billing: BillingApiSettings | null,
  ) {}

  /**
   * The account's plan, its subscription as last synced, its limits and what
   * it has used of them. Answers with billing off too, every account then on
   * the plan its row says.
   */
  async overview(userId: string, now = new Date()) {
    const { resetsAt } = monthOf(now);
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
      this.allowance.usedThisMonth(userId, now),
      this.prisma.product.count({ where: { userId } }),
      this.prisma.apiKey.count({
        where: { userId, revokedAt: null, disabledAt: null },
      }),
    ]);

    return {
      plan,
      billingEnabled: this.billing !== null,
      subscription,
      limits,
      usage: {
        aiProducts,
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
   * A customer Stripe no longer has is forgotten and replaced, once: the
   * sandbox's test data deleted would otherwise leave the account unable to
   * subscribe.
   *
   * @throws BillingDisabledError (503) while billing is off.
   * @throws AlreadySubscribedError (409) when the account is on Pro, or
   * Stripe already holds a Pro subscription the webhook has not brought in.
   */
  async checkout(userId: string) {
    const billing = this.enabled();

    try {
      return await this.openCheckout(userId, billing);
    } catch (error) {
      if (!(error instanceof StripeCustomerMissingError)) {
        throw error;
      }

      await this.forgetCustomer(userId, error.customerId);

      return this.openCheckout(userId, billing, error.customerId);
    }
  }

  /**
   * A Customer Portal page, where the owner cancels, changes the card and
   * reads invoices (B4.2).
   *
   * @throws BillingDisabledError (503) while billing is off.
   * @throws NoSubscriptionError (409) when the account never opened
   * Checkout, so Stripe has no customer to show; or Stripe no longer has the
   * account's customer, which is then forgotten, and the account on Free.
   */
  async portal(userId: string) {
    const { stripe } = this.enabled();
    const { stripeCustomerId } = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { stripeCustomerId: true },
    });

    if (stripeCustomerId === null) {
      throw new NoSubscriptionError();
    }

    try {
      return {
        url: await stripe.createPortalSession({
          customerId: stripeCustomerId,
          returnUrl: this.returnUrl('portal', 'closed'),
        }),
      };
    } catch (error) {
      if (!(error instanceof StripeCustomerMissingError)) {
        throw error;
      }

      await this.forgetCustomer(userId, error.customerId);

      throw new NoSubscriptionError(
        'Stripe no longer has this account as a customer, so there is nothing to manage; subscribing makes it anew',
      );
    }
  }

  /**
   * @param replacing the customer Stripe no longer has, when this checkout
   * makes one in its place.
   */
  private async openCheckout(
    userId: string,
    { stripe, proPriceId }: BillingApiSettings,
    replacing?: string,
  ) {
    await this.refuseIfProAtStripe(userId, stripe, proPriceId);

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

        const made = await stripe.createCustomer({
          userId,
          email: user.email,
          ...(replacing === undefined ? {} : { replacing }),
        });

        await tx.user.update({
          where: { id: userId },
          data: { stripeCustomerId: made },
        });

        return made;
      },
      // The customer is made under the account's lock, a Stripe request
      // inside the transaction (TECH_SPEC §7.8).
      { timeout: STRIPE_TRANSACTION_TIMEOUT_MS },
    );

    const url = await stripe.createCheckoutSession({
      customerId,
      priceId: proPriceId,
      userId,
      successUrl: this.returnUrl('checkout', 'success'),
      cancelUrl: this.returnUrl('checkout', 'cancelled'),
    });

    return { url };
  }

  // A payment the webhook has not brought in yet is still a subscription: a
  // second Checkout would sell the account another (B4.1). Asked before the
  // lock, as a read that only refuses, so no third Stripe call waits inside a
  // transaction (TECH_SPEC §7.8); two tabs at once may both pass, which B4.1
  // accepts.
  private async refuseIfProAtStripe(
    userId: string,
    stripe: BillingApiSettings['stripe'],
    proPriceId: string,
  ) {
    const { stripeCustomerId } = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { stripeCustomerId: true },
    });

    // An account that never opened Checkout has nothing at Stripe to find.
    if (stripeCustomerId === null) {
      return;
    }

    const listed = await stripe.listSubscriptions(stripeCustomerId);

    if (listed.some((s) => planOfSubscription(s, proPriceId) === 'PRO')) {
      throw new AlreadySubscribedError(
        'Stripe already holds a Pro subscription for the account; the plan changes within seconds',
      );
    }
  }

  /**
   * Forgets the account's customer, which Stripe no longer has, and the
   * subscription Relay held of it: Stripe has none either, so the account is
   * on Free, its keys switched to match (B5), as a sync would leave it. Only
   * that customer: one a checkout made in its place meanwhile is kept.
   */
  private async forgetCustomer(userId: string, customerId: string) {
    const forgotten = await this.prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);

      const { count } = await tx.user.updateMany({
        where: { id: userId, stripeCustomerId: customerId },
        data: { stripeCustomerId: null },
      });

      if (count === 0) {
        return false;
      }

      await tx.subscription.deleteMany({ where: { userId } });
      await this.entitlements.applyPlan(userId, tx);

      return true;
    });

    if (forgotten) {
      this.logger.warn(
        `Stripe has no customer ${customerId}; account ${userId} forgot it, and its subscription`,
      );
    }
  }

  private enabled() {
    if (this.billing === null) {
      throw new BillingDisabledError();
    }

    return this.billing;
  }

  // The dashboard's page, saying which of Stripe's pages the seller is back
  // from and how it ended, so it knows whether to wait for the plan.
  private returnUrl(from: 'checkout' | 'portal', outcome: string) {
    const url = new URL(this.enabled().returnUrl);

    url.searchParams.set(from, outcome);

    return url.toString();
  }
}
