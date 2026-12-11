import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { lockAccount } from '../prisma/account-lock.js';
import type { SharedEnv } from '../config/env.schema.js';
import { EntitlementsService } from './entitlements.service.js';
import { STRIPE_GATEWAY, type StripeGateway } from './stripe.gateway.js';
import { pickSubscription, planOf } from './subscription-plan.js';

/** What a sync did with its event. */
export type SyncOutcome =
  'synced' | 'already-processed' | 'unknown-customer' | 'no-such-event';

/**
 * Makes an account's plan match Stripe, in the worker (BILLING_SPEC B4.4).
 */
@Injectable()
export class BillingSyncService {
  private readonly logger = new Logger(BillingSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    private readonly config: ConfigService<SharedEnv, true>,
    @Inject(STRIPE_GATEWAY) private readonly stripe: StripeGateway | null,
  ) {}

  /**
   * Syncs the account a stored Stripe event names: lists the customer's
   * subscriptions from Stripe, writes the one that sets the plan, switches
   * API keys on or off to match (B5), and marks the event processed. Reads
   * nothing of the event but its customer, so events may arrive in any order
   * and twice: each sync writes what Stripe says now.
   *
   * Under the account's lock, which a checkout takes too: of two syncs of one
   * account, the second waits, then fetches, so an older read never
   * overwrites a newer one.
   *
   * @param stripeEventId the `StripeEvent` row's id, not Stripe's `evt_…`.
   * @throws when this process has billing off, or Stripe cannot be reached;
   * the queue retries, and the event stays unprocessed until one succeeds.
   */
  async sync(stripeEventId: string, now = new Date()): Promise<SyncOutcome> {
    const event = await this.prisma.stripeEvent.findUnique({
      where: { id: stripeEventId },
    });

    if (event === null) {
      this.logger.warn(`No Stripe event is stored as ${stripeEventId}`);

      return 'no-such-event';
    }

    if (event.processedAt !== null) {
      return 'already-processed';
    }

    const stripe = this.stripe;
    const proPriceId = this.config.get('STRIPE_PRICE_PRO', { infer: true });

    // The API took the event, so it has a key: this worker should too.
    if (stripe === null || proPriceId === undefined) {
      throw new Error(
        'Billing is off in this worker; set STRIPE_SECRET_KEY and STRIPE_PRICE_PRO as the API has them',
      );
    }

    const account = await this.prisma.user.findUnique({
      where: { stripeCustomerId: event.customerId },
      select: { id: true },
    });

    // A customer made by hand in Stripe's dashboard: no account to sync.
    if (account === null) {
      this.logger.warn(
        `Stripe event ${event.eventId} names customer ${event.customerId}, which no account has; marked processed`,
      );
      await this.prisma.stripeEvent.update({
        where: { id: event.id },
        data: { processedAt: now },
      });

      return 'unknown-customer';
    }

    const userId = account.id;

    return this.prisma.$transaction(
      async (tx) => {
        await lockAccount(tx, userId);

        // Read again under the lock: a sync of this event that held it first
        // has done all of this already.
        const { processedAt } = await tx.stripeEvent.findUniqueOrThrow({
          where: { id: event.id },
          select: { processedAt: true },
        });

        if (processedAt !== null) {
          return 'already-processed';
        }

        // Stripe as it is now: the event said only whose account to read.
        const listed = await stripe.listSubscriptions(event.customerId);
        const { chosen, alsoPro } = pickSubscription(listed, proPriceId);

        if (alsoPro.length > 0) {
          this.logger.warn(
            `Customer ${event.customerId} pays for Pro more than once; kept ${chosen?.id}, refund ${alsoPro.map(({ id }) => id).join(', ')} in Stripe's dashboard`,
          );
        }

        if (chosen === null) {
          await tx.subscription.deleteMany({ where: { userId } });
        } else {
          const row = {
            stripeSubscriptionId: chosen.id,
            status: chosen.status,
            plan: planOf(chosen, proPriceId),
            currentPeriodEnd: chosen.currentPeriodEnd,
            cancelAtPeriodEnd: chosen.cancelAtPeriodEnd,
            syncedAt: now,
          };

          await tx.subscription.upsert({
            where: { userId },
            create: { userId, ...row },
            update: row,
          });
        }

        const keys = await this.entitlements.applyPlan(userId, tx);

        await tx.stripeEvent.update({
          where: { id: event.id },
          data: { processedAt: now },
        });

        this.logger.log(
          `Synced account ${userId} from Stripe event ${event.eventId} (${event.type}): ${chosen?.status ?? 'no subscription'}; API keys ${keys.enabled} on, ${keys.disabled} off`,
        );

        return 'synced';
      },
      // One Stripe request inside, given 5 s by the SDK: Prisma's default of
      // 5 s for the whole transaction would cut it off.
      { timeout: 10_000 },
    );
  }
}
