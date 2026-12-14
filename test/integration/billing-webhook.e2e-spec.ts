import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaModule } from '../../src/prisma/prisma.module.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { WorkerEnv } from '../../src/config/env.schema.js';
import { BillingModule } from '../../src/billing/billing.module.js';
import {
  BILLING_QUEUE,
  type BillingMessage,
} from '../../src/billing/billing-queue.js';
import { BillingSyncService } from '../../src/billing/billing-sync.service.js';
import { EntitlementsService } from '../../src/billing/entitlements.service.js';
import { STRIPE_GATEWAY } from '../../src/billing/stripe.gateway.js';
import { BillingProcessor } from '../../src/worker/billing.processor.js';
import {
  createTestModule,
  createThrowawayUser,
  deleteUsers,
  putOnPlan,
} from '../support/db.js';
import {
  FakeStripe,
  PRO_PRICE,
  signed,
  startAppWithStripe,
  stripeEvent,
  subscription,
} from '../support/fake-stripe.js';

// Stripe's side of billing (BILLING_SPEC B4.3, B4.4, B9): the webhook that
// takes its events in, the sync that makes an account match Stripe, and the
// two together through the queue. A fake stands in for Stripe's API; the
// signatures are the real SDK's.
describe('billing from Stripe', () => {
  let app: INestApplication;
  let server: Server;
  let queue: Queue<BillingMessage>;
  const stripe = new FakeStripe();
  const users: string[] = [];
  const customers: string[] = [];

  // The worker's side: the sync, with the worker's configuration.
  let worker: TestingModule;
  let prisma: PrismaService;
  let sync: BillingSyncService;

  const deliver = (delivery: { payload: string; signature?: string }) => {
    const post = request(server)
      .post('/billing/webhook')
      .set('Content-Type', 'application/json');

    return (
      delivery.signature === undefined
        ? post
        : post.set('Stripe-Signature', delivery.signature)
    ).send(delivery.payload);
  };

  /** An account with a Stripe customer, as Checkout leaves one. */
  const customer = async (label: string) => {
    const userId = await createThrowawayUser(prisma, `stripe-${label}`);
    const customerId = `cus_test_${randomUUID()}`;

    await prisma.user.update({
      where: { id: userId },
      data: { stripeCustomerId: customerId },
    });
    users.push(userId);
    customers.push(customerId);

    return { userId, customerId };
  };

  const stored = (customerId: string, type = 'customer.subscription.updated') =>
    prisma.stripeEvent.create({
      data: { eventId: `evt_test_${randomUUID()}`, type, customerId },
    });

  const rowsOf = (eventId: string) =>
    prisma.stripeEvent.findMany({ where: { eventId } });

  const subscriptionOf = (userId: string) =>
    prisma.subscription.findUnique({ where: { userId } });

  const planOf = (userId: string) =>
    worker.get(EntitlementsService).planOf(userId);

  beforeAll(async () => {
    ({ app, server } = await startAppWithStripe(stripe));
    queue = app.get(getQueueToken(BILLING_QUEUE));
    worker = await createTestModule(
      {
        imports: [PrismaModule, BillingModule],
        providers: [BillingSyncService],
      },
      (builder) => builder.overrideProvider(STRIPE_GATEWAY).useValue(stripe),
    );
    prisma = worker.get(PrismaService);
    sync = worker.get(BillingSyncService);
  });

  afterAll(async () => {
    // What a test left queued, so no later worker on this Redis picks it up.
    const rows = await prisma.stripeEvent.findMany({
      where: { customerId: { in: customers } },
    });

    await Promise.all(
      rows.map(async ({ id }) => (await queue.getJob(id))?.remove()),
    );
    await prisma.stripeEvent.deleteMany({
      where: { customerId: { in: customers } },
    });
    await deleteUsers(prisma, users);
    await worker.close();
    await app.close();
    vi.unstubAllEnvs();
  });

  describe('the webhook', () => {
    it('stores an event that can change a plan and queues its sync, once however often Stripe delivers it', async () => {
      const { customerId } = await customer('twice');
      const event = stripeEvent('customer.subscription.created', customerId);

      for (const _ of [1, 2]) {
        const { body } = await deliver(signed(event)).expect(200);

        expect(body.data).toEqual({ outcome: 'queued' });
      }

      const rows = await rowsOf(event.id);
      const waiting = await queue.getJobs([
        'waiting',
        'delayed',
        'prioritized',
      ]);

      expect(rows).toMatchObject([
        {
          type: 'customer.subscription.created',
          customerId,
          processedAt: null,
        },
      ]);
      expect(
        waiting.filter((entry) => entry.data.stripeEventId === rows[0]!.id),
      ).toHaveLength(1);
      expect((await queue.getJob(rows[0]!.id))?.opts).toMatchObject({
        attempts: 5,
        backoff: { type: 'exponential', delay: 2000 },
      });
    });

    it('queues nothing for an event already synced', async () => {
      const { customerId } = await customer('synced');
      const event = stripeEvent('customer.subscription.updated', customerId);
      const row = await prisma.stripeEvent.create({
        data: {
          eventId: event.id,
          type: event.type,
          customerId,
          processedAt: new Date(),
        },
      });

      const { body } = await deliver(signed(event)).expect(200);

      expect(body.data).toEqual({ outcome: 'already-processed' });
      expect(await queue.getJob(row.id)).toBeUndefined();
    });

    it('answers an event that cannot change a plan, and keeps nothing of it', async () => {
      const event = stripeEvent('invoice.paid', `cus_test_${randomUUID()}`);

      const { body } = await deliver(signed(event)).expect(200);

      expect(body.data).toEqual({ outcome: 'ignored' });
      expect(await rowsOf(event.id)).toEqual([]);
    });

    // A signature over the bytes, not the JSON: written with other spacing,
    // the body parsed and serialised again would not match.
    it('verifies the bytes Stripe signed, not the JSON written again', async () => {
      const { customerId } = await customer('bytes');
      const event = stripeEvent('customer.subscription.updated', customerId);

      await deliver(
        signed(event, { payload: JSON.stringify(event, null, 2) }),
      ).expect(200);

      expect(await rowsOf(event.id)).toHaveLength(1);
    });

    const now = () => Math.floor(Date.now() / 1000);

    it.each([
      ['without a signature', (payload: string) => ({ payload })],
      [
        'signed with another secret',
        (payload: string) =>
          signed({}, { payload, secret: 'whsec_someone_else' }),
      ],
      [
        'whose body changed after signing',
        (payload: string) => ({
          payload: payload.replace('updated', 'created'),
          signature: signed({}, { payload }).signature,
        }),
      ],
      [
        'signed more than five minutes ago',
        (payload: string) => signed({}, { payload, timestamp: now() - 301 }),
      ],
    ])('refuses a delivery %s, storing nothing', async (_, delivery) => {
      const event = stripeEvent(
        'customer.subscription.updated',
        `cus_test_${randomUUID()}`,
      );

      const { body } = await deliver(delivery(JSON.stringify(event))).expect(
        400,
      );

      expect(body.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
      expect(
        await prisma.stripeEvent.count({
          where: { eventId: { in: [event.id] } },
        }),
      ).toBe(0);
    });

    it('takes no login and is not in the API reference', async () => {
      const { body } = await request(server)
        .get('/docs/openapi.json')
        .expect(200);

      expect(Object.keys(body.paths)).not.toContain('/billing/webhook');
    });
  });

  describe('the sync', () => {
    it('makes the account Pro from what Stripe lists, and marks the event processed', async () => {
      const { userId, customerId } = await customer('pro');
      const listed = subscription({ cancelAtPeriodEnd: true });
      const event = await stored(customerId);

      stripe.subscriptions.set(customerId, [listed]);

      expect(await sync.sync(event.id)).toBe('synced');
      expect(await subscriptionOf(userId)).toMatchObject({
        stripeSubscriptionId: listed.id,
        status: 'active',
        plan: 'PRO',
        currentPeriodEnd: listed.currentPeriodEnd,
        cancelAtPeriodEnd: true,
      });
      expect(
        (
          await prisma.stripeEvent.findUniqueOrThrow({
            where: { id: event.id },
          })
        ).processedAt,
      ).not.toBeNull();
    });

    it.each([
      ['active', 'PRO'],
      ['trialing', 'PRO'],
      // Stripe is still retrying the card.
      ['past_due', 'PRO'],
      ['canceled', 'FREE'],
      ['unpaid', 'FREE'],
      ['paused', 'FREE'],
      ['incomplete', 'FREE'],
      ['incomplete_expired', 'FREE'],
    ])('reads a subscription %s as %s', async (status, plan) => {
      const { userId, customerId } = await customer(`status-${status}`);

      stripe.subscriptions.set(customerId, [subscription({ status })]);
      await sync.sync((await stored(customerId)).id);

      expect(await subscriptionOf(userId)).toMatchObject({ status, plan });
    });

    it('reads an active subscription to another price as Free', async () => {
      const { userId, customerId } = await customer('other-price');

      stripe.subscriptions.set(customerId, [
        subscription({ priceIds: ['price_test_other'] }),
      ]);
      await sync.sync((await stored(customerId)).id);

      expect(await planOf(userId)).toBe('FREE');
    });

    it('keeps the newest that makes Pro, over a newer one that ended', async () => {
      const { userId, customerId } = await customer('newest');
      const day = 86_400_000;
      const older = subscription({ createdAt: new Date(Date.now() - 2 * day) });
      const newer = subscription({ createdAt: new Date(Date.now() - day) });
      const ended = subscription({ status: 'canceled' });

      stripe.subscriptions.set(customerId, [older, ended, newer]);
      await sync.sync((await stored(customerId)).id);

      expect(await subscriptionOf(userId)).toMatchObject({
        stripeSubscriptionId: newer.id,
        plan: 'PRO',
      });
    });

    it('puts an account Stripe lists no subscription for on Free', async () => {
      const { userId, customerId } = await customer('none');

      await putOnPlan(prisma, userId, 'PRO');
      stripe.subscriptions.set(customerId, []);
      await sync.sync((await stored(customerId)).id);

      expect(await subscriptionOf(userId)).toBeNull();
      expect(await planOf(userId)).toBe('FREE');
    });

    it('switches surplus API keys off on a downgrade, and on again with Pro', async () => {
      const { userId, customerId } = await customer('keys');

      await putOnPlan(prisma, userId, 'PRO');
      for (const name of ['a', 'b', 'c']) {
        await prisma.apiKey.create({
          data: {
            userId,
            name,
            prefix: 'relay_x',
            hash: `hash-${randomUUID()}`,
            scopes: ['read'],
          },
        });
      }
      const off = () =>
        prisma.apiKey.count({ where: { userId, disabledAt: { not: null } } });

      stripe.subscriptions.set(customerId, [
        subscription({ status: 'canceled' }),
      ]);
      await sync.sync((await stored(customerId)).id);
      expect(await off()).toBe(2);

      stripe.subscriptions.set(customerId, [subscription()]);
      await sync.sync((await stored(customerId)).id);
      expect(await off()).toBe(0);
    });

    it('syncs an event once', async () => {
      const { customerId } = await customer('once');
      const event = await stored(customerId);

      stripe.subscriptions.set(customerId, [subscription()]);

      expect(await sync.sync(event.id)).toBe('synced');
      expect(await sync.sync(event.id)).toBe('already-processed');
      expect(stripe.listings(customerId)).toBe(1);
    });

    it('marks an event about a customer no account has processed, changing nothing', async () => {
      const customerId = `cus_test_${randomUUID()}`;
      customers.push(customerId);
      const event = await stored(customerId);

      expect(await sync.sync(event.id)).toBe('unknown-customer');
      expect(stripe.listings(customerId)).toBe(0);
      expect(
        (
          await prisma.stripeEvent.findUniqueOrThrow({
            where: { id: event.id },
          })
        ).processedAt,
      ).not.toBeNull();
    });

    it('leaves the event owed when Stripe cannot be reached, for the queue to retry', async () => {
      const { userId, customerId } = await customer('unreachable');
      const event = await stored(customerId);

      await putOnPlan(prisma, userId, 'PRO');
      stripe.listError = new Error('connect ETIMEDOUT');

      try {
        await expect(sync.sync(event.id)).rejects.toThrow('ETIMEDOUT');
      } finally {
        stripe.listError = null;
      }

      expect(
        (
          await prisma.stripeEvent.findUniqueOrThrow({
            where: { id: event.id },
          })
        ).processedAt,
      ).toBeNull();
      expect(await planOf(userId)).toBe('PRO');
    });

    // Without the account's lock, the first sync's slow, older read would be
    // written over the second's newer one.
    it('writes the later of two reads when two syncs of one account overlap', async () => {
      const { userId, customerId } = await customer('overlap');

      stripe.subscriptions.set(customerId, [subscription()]);
      stripe.listDelayMs = 300;

      const first = sync.sync((await stored(customerId)).id);

      await vi.waitFor(() => expect(stripe.listings(customerId)).toBe(1));
      stripe.listDelayMs = 0;
      stripe.subscriptions.set(customerId, [
        subscription({ status: 'canceled' }),
      ]);

      const second = sync.sync((await stored(customerId)).id);

      await Promise.all([first, second]);

      expect(await subscriptionOf(userId)).toMatchObject({
        status: 'canceled',
        plan: 'FREE',
      });
    });
  });

  // The webhook and a worker's processor, as they run: the done-when of
  // BILLING_SPEC B9.
  describe('through the queue', () => {
    let processor: TestingModule;

    const processed = (eventId: string) =>
      vi.waitFor(
        async () => {
          const [row] = await rowsOf(eventId);

          expect(row?.processedAt).not.toBeNull();
        },
        { timeout: 10_000, interval: 50 },
      );

    beforeAll(async () => {
      processor = await createTestModule(
        {
          imports: [
            PrismaModule,
            BillingModule,
            BullModule.forRootAsync({
              inject: [ConfigService],
              useFactory: (config: ConfigService<WorkerEnv, true>) => ({
                connection: { url: config.get('REDIS_URL', { infer: true }) },
              }),
            }),
            BullModule.registerQueue({ name: BILLING_QUEUE }),
          ],
          providers: [BillingSyncService, BillingProcessor],
        },
        (builder) => builder.overrideProvider(STRIPE_GATEWAY).useValue(stripe),
      );
    });

    afterAll(async () => {
      await processor.close();
    });

    it('makes an account Pro once its subscription is created, however often Stripe delivers the event', async () => {
      const { userId, customerId } = await customer('delivered');
      const event = stripeEvent('customer.subscription.created', customerId);

      stripe.subscriptions.set(customerId, [subscription()]);
      await deliver(signed(event)).expect(200);
      await deliver(signed(event)).expect(200);
      await processed(event.id);

      expect(await planOf(userId)).toBe('PRO');
      expect(await rowsOf(event.id)).toHaveLength(1);
      expect(stripe.listings(customerId)).toBe(1);
    });

    // The payloads say the opposite of what Stripe now holds, and arrive in
    // the wrong order: neither is read.
    it('ends on what Stripe holds whatever order the events arrive in', async () => {
      const { userId, customerId } = await customer('out-of-order');
      const deleted = stripeEvent('customer.subscription.deleted', customerId, {
        status: 'canceled',
      });
      const updated = stripeEvent('customer.subscription.updated', customerId, {
        status: 'active',
        items: { data: [{ price: { id: PRO_PRICE } }] },
      });

      await putOnPlan(prisma, userId, 'PRO');
      stripe.subscriptions.set(customerId, [
        subscription({ status: 'canceled' }),
      ]);
      await deliver(signed(deleted)).expect(200);
      await deliver(signed(updated)).expect(200);
      await processed(deleted.id);
      await processed(updated.id);

      expect(await planOf(userId)).toBe('FREE');
    });
  });
});
