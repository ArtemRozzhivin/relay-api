import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { lockAccount } from '../prisma/account-lock.js';
import type { Plan } from '../generated/prisma/enums.js';
import type { WorkerEnv } from '../config/env.schema.js';
import { EntitlementsService } from './entitlements.service.js';
import { dayOf, monthOf, toMicros } from './periods.js';

/** What `UsageCounter` counts for the model: products sent to it. */
export const AI_PRODUCTS = 'ai_products';

/** The answer to a batch asking for its products' share of the allowance. */
export type AllowanceAnswer =
  | { taken: true }
  | {
      taken: false;
      plan: Plan;
      limit: number;
      used: number;
      resetsAt: Date;
    };

/**
 * What the model may still be asked, before anyone pays for it (BILLING_SPEC
 * B6): each account's monthly allowance, and the whole server's budget for
 * the day. Both are asked by `ai.enrich` before a request, never after.
 */
@Injectable()
export class AiAllowanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    private readonly config: ConfigService<WorkerEnv, true>,
  ) {}

  /**
   * Takes `amount` products from the account's allowance for the month, for
   * the job `jobId`, whole or not at all. Once per job: the `SideEffect`
   * `<jobId>:quota` (D27) is written with the count, so a retry, a crash or a
   * re-drive finds it and is let through without counting again.
   *
   * Under the account's lock, which the billing sync also takes, so two
   * batches cannot both take the last of the allowance, nor a plan change land
   * between the count and the write.
   *
   * @param amount products the model will be asked about; 0 takes nothing.
   * @returns `taken: true` when the job may ask, or what was in the way.
   */
  async take(
    userId: string,
    jobId: string,
    amount: number,
    now = new Date(),
  ): Promise<AllowanceAnswer> {
    if (amount === 0) {
      return { taken: true };
    }

    const effectKey = `${jobId}:quota`;
    const { period, resetsAt } = monthOf(now);
    const counter = {
      userId_period_metric: { userId, period, metric: AI_PRODUCTS },
    };

    return this.prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);

      const paid = await tx.sideEffect.findUnique({
        where: { effectKey },
        select: { id: true },
      });

      if (paid) {
        return { taken: true };
      }

      const { plan, aiProductsPerMonth: limit } =
        await this.entitlements.limitsOf(userId, tx);
      const used =
        (
          await tx.usageCounter.findUnique({
            where: counter,
            select: { used: true },
          })
        )?.used ?? 0;

      if (used + amount > limit) {
        return { taken: false, plan, limit, used, resetsAt };
      }

      await tx.usageCounter.upsert({
        where: counter,
        create: { userId, period, metric: AI_PRODUCTS, used: amount },
        update: { used: { increment: amount } },
      });
      await tx.sideEffect.create({
        data: {
          effectKey,
          jobId,
          kind: 'quota',
          detail: { metric: AI_PRODUCTS, period, amount },
        },
      });

      return { taken: true };
    });
  }

  /**
   * Whether the server has spent its `AI_DAILY_BUDGET_USD` for the UTC day.
   * A read, not a reservation: requests already in flight still finish, so a
   * day can end over its budget by what the AI queue had in flight.
   *
   * @returns false when no budget is set, as for the fake.
   */
  async budgetSpent(now = new Date()) {
    const budget = this.config.get('AI_DAILY_BUDGET_USD', { infer: true });

    if (budget === undefined) {
      return false;
    }

    const today = await this.prisma.aiSpendDay.findUnique({
      where: { day: dayOf(now) },
      select: { costMicros: true },
    });

    return (today?.costMicros ?? 0n) >= toMicros(budget);
  }
}
