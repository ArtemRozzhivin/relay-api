import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { Plan } from '../generated/prisma/enums.js';
import { PLAN_LIMITS, type PlanLimits } from './plans.js';

/**
 * The single answer to "what plan, which limits" (BILLING_SPEC B3, B5). Read
 * inside the transaction that acts on the answer, under the account's lock,
 * which the sync that changes a plan takes too: a limit cannot change between
 * a count and the write that depends on it.
 */
@Injectable()
export class EntitlementsService {
  constructor(private readonly prisma: PrismaService) {}

  /** The account's plan: Free unless a subscription row says Pro. */
  async planOf(
    userId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<Plan> {
    const subscription = await client.subscription.findUnique({
      where: { userId },
      select: { plan: true },
    });

    return subscription?.plan ?? 'FREE';
  }

  /** The account's plan and what it allows. */
  async limitsOf(
    userId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<{ plan: Plan } & PlanLimits> {
    const plan = await this.planOf(userId, client);

    return { plan, ...PLAN_LIMITS[plan] };
  }

  /**
   * Brings the account's API keys in line with its plan (B5). Run by every
   * sync, whether the plan changed or not, so it ranks the keys already on
   * first: a sync on the same plan then changes nothing, and never swaps the
   * key a seller replaced for one a downgrade switched off. Within each group,
   * oldest first: a downgrade keeps the key an integration has used longest,
   * and an upgrade switches the oldest back on. Never deletes or revokes one.
   *
   * @param tx a transaction holding the account's lock, the one that wrote
   * the new plan.
   * @returns how many keys it switched on and off.
   */
  async applyPlan(userId: string, tx: Prisma.TransactionClient) {
    const { apiKeys: limit } = await this.limitsOf(userId, tx);
    const unrevoked = await tx.apiKey.findMany({
      where: { userId, revokedAt: null },
      // id breaks a tie, so two keys made in one millisecond are ranked the
      // same way on every change.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, disabledAt: true },
    });

    const ranked = [
      ...unrevoked.filter(({ disabledAt }) => disabledAt === null),
      ...unrevoked.filter(({ disabledAt }) => disabledAt !== null),
    ];
    const on = ranked
      .slice(0, limit)
      .filter(({ disabledAt }) => disabledAt !== null);
    const off = ranked
      .slice(limit)
      .filter(({ disabledAt }) => disabledAt === null);

    const enabled = await tx.apiKey.updateMany({
      where: { id: { in: on.map(({ id }) => id) } },
      data: { disabledAt: null },
    });
    const disabled = await tx.apiKey.updateMany({
      where: { id: { in: off.map(({ id }) => id) } },
      data: { disabledAt: new Date() },
    });

    return { enabled: enabled.count, disabled: disabled.count };
  }
}
