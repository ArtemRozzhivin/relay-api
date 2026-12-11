import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { TestingModule } from '@nestjs/testing';
import { PrismaModule } from '../../src/prisma/prisma.module.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { EntitlementsService } from '../../src/billing/entitlements.service.js';
import {
  AI_PRODUCTS,
  AiAllowanceService,
} from '../../src/billing/ai-allowance.service.js';
import { BillingModule } from '../../src/billing/billing.module.js';
import { monthOf } from '../../src/billing/periods.js';
import type { WorkerEnv } from '../../src/config/env.schema.js';
import {
  createTestModule,
  createThrowawayUser,
  deleteUsers,
  seedJob,
} from '../support/db.js';
import { whileLastPlaceIsTaken } from '../support/account-lock.js';

// What the model may still be asked (BILLING_SPEC B6), against Postgres: an
// account's allowance for the month, and the server's budget for the day.
describe('the AI allowance', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let allowance: AiAllowanceService;
  const users: string[] = [];

  const account = async () => {
    const userId = await createThrowawayUser(prisma, 'allowance');

    users.push(userId);

    return userId;
  };

  const jobOf = async (userId: string) =>
    (await seedJob(prisma, { userId, type: 'ai.enrich', payload: {} })).id;

  const used = async (userId: string, period: string) =>
    (
      await prisma.usageCounter.findUnique({
        where: {
          userId_period_metric: { userId, period, metric: AI_PRODUCTS },
        },
      })
    )?.used ?? 0;

  beforeAll(async () => {
    moduleRef = await createTestModule({
      imports: [PrismaModule, BillingModule],
    });
    prisma = moduleRef.get(PrismaService);
    allowance = moduleRef.get(AiAllowanceService);
  });

  afterAll(async () => {
    await deleteUsers(prisma, users);
    await moduleRef?.close();
  });

  // Two batches at once, the other taking the last five products while this
  // one asks: without the account's lock, this one would read five left too,
  // and the account would end the month five over.
  it('makes a batch wait for one taking the last of it, then refuses it', async () => {
    const userId = await account();
    const { period } = monthOf(new Date());
    const mine = await jobOf(userId);

    await prisma.usageCounter.create({
      data: { userId, period, metric: AI_PRODUCTS, used: 95 },
    });

    const answer = await whileLastPlaceIsTaken(
      prisma,
      userId,
      (tx) =>
        tx.usageCounter.update({
          where: {
            userId_period_metric: { userId, period, metric: AI_PRODUCTS },
          },
          data: { used: { increment: 5 } },
        }),
      () => allowance.take(userId, mine, 5),
    );

    expect(answer).toMatchObject({ taken: false, used: 100 });
    expect(await used(userId, period)).toBe(100);
  });

  it('counts a job once, however often it asks', async () => {
    const userId = await account();
    const jobId = await jobOf(userId);
    const { period } = monthOf(new Date());

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await allowance.take(userId, jobId, 20)).toEqual({ taken: true });
    }

    expect(await used(userId, period)).toBe(20);
  });

  it('starts each calendar month, in UTC, from nothing', async () => {
    const userId = await account();
    const lastOfMonth = new Date('2099-01-31T23:59:59Z');
    const firstOfNext = new Date('2099-02-01T00:00:00Z');

    await allowance.take(userId, await jobOf(userId), 100, lastOfMonth);

    expect(
      await allowance.take(userId, await jobOf(userId), 1, lastOfMonth),
    ).toEqual({
      taken: false,
      plan: 'FREE',
      limit: 100,
      used: 100,
      resetsAt: firstOfNext,
    });
    expect(
      await allowance.take(userId, await jobOf(userId), 100, firstOfNext),
    ).toEqual({ taken: true });
    expect(await used(userId, '2099-01')).toBe(100);
    expect(await used(userId, '2099-02')).toBe(100);
  });

  // A day far ahead, written here rather than added up from other tests'
  // requests.
  describe("the server's budget for the day", () => {
    const DAY = new Date('2099-05-06T00:00:00Z');
    const NOON = new Date('2099-05-06T12:00:00Z');

    const budgetOf = (budget: number | undefined) =>
      new AiAllowanceService(prisma, new EntitlementsService(prisma), {
        get: () => budget,
      } as unknown as ConfigService<WorkerEnv, true>);

    const spend = (costMicros: bigint) =>
      prisma.aiSpendDay.upsert({
        where: { day: DAY },
        create: { day: DAY, costMicros },
        update: { costMicros },
      });

    afterAll(() => prisma.aiSpendDay.deleteMany({ where: { day: DAY } }));

    it('is spent once the day reaches it, not before', async () => {
      await spend(249_999n);
      expect(await budgetOf(0.25).budgetSpent(NOON)).toBe(false);

      await spend(250_000n);
      expect(await budgetOf(0.25).budgetSpent(NOON)).toBe(true);
    });

    it('is never spent on a day with no requests', async () => {
      expect(
        await budgetOf(0.25).budgetSpent(new Date('2099-05-07T12:00:00Z')),
      ).toBe(false);
    });

    it('is never spent when none is set, as for the fake', async () => {
      await spend(1_000_000_000n);

      expect(await budgetOf(undefined).budgetSpent(NOON)).toBe(false);
    });
  });
});
