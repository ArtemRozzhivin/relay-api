import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { AI_PRODUCTS } from '../../src/billing/ai-allowance.service.js';
import { monthOf } from '../../src/billing/periods.js';
import { PLAN_LIMITS } from '../../src/billing/plans.js';
import { registerAndLogin, startApp } from '../support/http.js';
import { deleteUsers, putOnPlan } from '../support/db.js';
import {
  FakeStripe,
  PRO_PRICE,
  RETURN_URL,
  startAppWithStripe,
  subscription,
} from '../support/fake-stripe.js';

// The owner's side of billing over HTTP (BILLING_SPEC B4.1, B4.2, B7), with a
// fake standing in for Stripe: what an account is on and has used, and the
// links to Stripe's pages, none of which grants a plan.
describe('billing over HTTP', () => {
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaService;
  let stripe: FakeStripe;
  const users: string[] = [];

  const register = async (label: string) => {
    const account = await registerAndLogin(server, `billing-${label}`);

    users.push(account.userId);

    return account;
  };

  const as = (token: string) => ({
    overview: () =>
      request(server).get('/billing').set('Authorization', `Bearer ${token}`),
    checkout: () =>
      request(server)
        .post('/billing/checkout')
        .set('Authorization', `Bearer ${token}`),
    portal: () =>
      request(server)
        .post('/billing/portal')
        .set('Authorization', `Bearer ${token}`),
  });

  const customerOf = async (userId: string) =>
    (
      await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { stripeCustomerId: true },
      })
    ).stripeCustomerId;

  beforeAll(async () => {
    stripe = new FakeStripe();
    ({ app, server, prisma } = await startAppWithStripe(stripe));
  });

  afterAll(async () => {
    await deleteUsers(prisma, users);
    await app.close();
    vi.unstubAllEnvs();
  });

  describe('GET /billing', () => {
    it('shows a new account on Free, with nothing used', async () => {
      const { token } = await register('new');

      const { body } = await as(token).overview().expect(200);

      expect(body.data).toEqual({
        plan: 'FREE',
        billingEnabled: true,
        subscription: null,
        limits: PLAN_LIMITS.FREE,
        usage: {
          aiProducts: 0,
          aiResetsAt: monthOf(new Date()).resetsAt.toISOString(),
          products: 0,
          apiKeys: 0,
        },
      });
    });

    it('shows a Pro account its subscription, its limits and what it has used', async () => {
      const { token, userId } = await register('pro');

      await putOnPlan(prisma, userId, 'PRO');
      await prisma.usageCounter.create({
        data: {
          userId,
          period: monthOf(new Date()).period,
          metric: AI_PRODUCTS,
          used: 37,
        },
      });
      await prisma.product.create({
        data: {
          userId,
          sku: 'MUG',
          name: 'Mug',
          priceCents: 100,
          currency: 'EUR',
        },
      });
      // Switched on, revoked and switched off: only the first counts.
      for (const extra of [
        {},
        { revokedAt: new Date() },
        { disabledAt: new Date() },
      ]) {
        await prisma.apiKey.create({
          data: {
            userId,
            name: 'k',
            prefix: 'relay_x',
            hash: `hash-${Math.random()}`,
            scopes: ['read'],
            ...extra,
          },
        });
      }

      const { body } = await as(token).overview().expect(200);

      expect(body.data).toMatchObject({
        plan: 'PRO',
        subscription: {
          status: 'active',
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
        },
        limits: PLAN_LIMITS.PRO,
        usage: { aiProducts: 37, products: 1, apiKeys: 1 },
      });
    });
  });

  describe('POST /billing/checkout', () => {
    it("links to Stripe's page for Pro, as the account's customer, and grants nothing", async () => {
      const { token, userId, email } = await register('checkout');

      const { body } = await as(token).checkout().expect(200);
      const customerId = await customerOf(userId);

      expect(customerId).toMatch(/^cus_test_/);
      expect(body.data).toEqual({
        url: `https://checkout.stripe.test/c/${customerId}`,
      });
      expect(stripe.customers.filter((c) => c.userId === userId)).toEqual([
        { id: customerId, userId, email },
      ]);
      expect(stripe.checkouts.at(-1)).toEqual({
        customerId,
        priceId: PRO_PRICE,
        userId,
        successUrl: `${RETURN_URL}?checkout=success`,
        cancelUrl: `${RETURN_URL}?checkout=cancelled`,
      });

      // Only Stripe's word, through the webhook, makes an account Pro.
      expect((await as(token).overview().expect(200)).body.data.plan).toBe(
        'FREE',
      );
    });

    it('makes the customer once, however often the account opens checkout', async () => {
      const { token, userId } = await register('again');

      await as(token).checkout().expect(200);
      await as(token).checkout().expect(200);

      expect(stripe.customers.filter((c) => c.userId === userId)).toHaveLength(
        1,
      );
    });

    // Without the account's lock, both would find no customer and make one.
    it('makes one customer when two requests arrive at once', async () => {
      const { token, userId } = await register('race');

      stripe.customerDelayMs = 200;

      try {
        await Promise.all([
          as(token).checkout().expect(200),
          as(token).checkout().expect(200),
        ]);
      } finally {
        stripe.customerDelayMs = 0;
      }

      expect(stripe.customers.filter((c) => c.userId === userId)).toHaveLength(
        1,
      );
    });

    it('refuses an account already on Pro, asking Stripe nothing', async () => {
      const { token, userId } = await register('already');

      await putOnPlan(prisma, userId, 'PRO');
      const before = stripe.checkouts.length;

      const { body } = await as(token).checkout().expect(409);

      expect(body.error.code).toBe('ALREADY_SUBSCRIBED');
      expect(stripe.checkouts).toHaveLength(before);
      expect(await customerOf(userId)).toBeNull();
    });

    // Paid, and back on the dashboard before Stripe's webhook: Relay's row
    // still says Free, and a second Checkout would sell a second Pro.
    it('refuses a checkout once Stripe holds a payment the webhook has not brought in', async () => {
      const { token, userId } = await register('paid');

      await as(token).checkout().expect(200);
      const customerId = (await customerOf(userId))!;
      const before = stripe.checkouts.length;

      stripe.subscriptions.set(customerId, [subscription()]);
      const { body } = await as(token).checkout().expect(409);

      expect(body.error).toMatchObject({
        code: 'ALREADY_SUBSCRIBED',
        message: expect.stringMatching(/^Stripe already holds/),
      });
      expect(stripe.checkouts).toHaveLength(before);
    });

    it('lets an account whose subscription ended subscribe again', async () => {
      const { token, userId } = await register('ended');

      await as(token).checkout().expect(200);
      stripe.subscriptions.set((await customerOf(userId))!, [
        subscription({ status: 'canceled' }),
      ]);

      await as(token).checkout().expect(200);
    });

    // The sandbox's test data deleted: without this, the account could not
    // subscribe again until someone edited the database.
    it('replaces a customer Stripe no longer has, and opens checkout as the new one', async () => {
      const { token, userId, email } = await register('replaced');

      await as(token).checkout().expect(200);
      const gone = (await customerOf(userId))!;

      stripe.deleted.add(gone);
      const { body } = await as(token).checkout().expect(200);
      const customerId = await customerOf(userId);

      expect(customerId).not.toBe(gone);
      expect(stripe.customers.filter((c) => c.userId === userId)).toEqual([
        { id: gone, userId, email },
        { id: customerId, userId, email, replacing: gone },
      ]);
      expect(body.data.url).toBe(
        `https://checkout.stripe.test/c/${customerId}`,
      );
    });
  });

  describe('POST /billing/portal', () => {
    it("links to Stripe's page for the account's customer", async () => {
      const { token, userId } = await register('portal');

      await as(token).checkout().expect(200);
      const { body } = await as(token).portal().expect(200);
      const customerId = await customerOf(userId);

      expect(body.data.url).toBe(`https://billing.stripe.test/p/${customerId}`);
      expect(stripe.portals.at(-1)).toEqual({
        customerId,
        returnUrl: `${RETURN_URL}?portal=closed`,
      });
    });

    it('refuses an account that never opened checkout', async () => {
      const { token } = await register('never');

      const { body } = await as(token).portal().expect(409);

      expect(body.error.code).toBe('NO_SUBSCRIPTION');
    });

    // Stripe has no customer, so no subscription either: the account is left
    // as a sync would leave it, on Free, and can subscribe anew.
    it('forgets a customer Stripe no longer has, and the Pro it held', async () => {
      const { token, userId } = await register('forgotten');

      await as(token).checkout().expect(200);
      await putOnPlan(prisma, userId, 'PRO');
      stripe.deleted.add((await customerOf(userId))!);

      const { body } = await as(token).portal().expect(409);

      expect(body.error).toMatchObject({
        code: 'NO_SUBSCRIPTION',
        message: expect.stringMatching(/^Stripe no longer has this account/),
      });
      expect(await customerOf(userId)).toBeNull();
      expect((await as(token).overview().expect(200)).body.data).toMatchObject({
        plan: 'FREE',
        subscription: null,
      });
      await as(token).checkout().expect(200);
    });
  });

  it.each([
    ['GET', '/billing'],
    ['POST', '/billing/checkout'],
    ['POST', '/billing/portal'],
  ])('answers %s %s without a session with 401', async (method, path) => {
    await (
      method === 'GET' ? request(server).get(path) : request(server).post(path)
    ).expect(401);
  });

  it('refuses an API key: billing is the owner’s, not a script’s', async () => {
    const { token } = await register('key');
    const { body: made } = await request(server)
      .post('/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Sync', scopes: ['read', 'write'] })
      .expect(201);

    const { body } = await request(server)
      .get('/billing')
      .set('Authorization', `Bearer ${made.data.key}`)
      .expect(403);

    expect(body.error.code).toBe('API_KEY_NOT_ALLOWED');
  });
});

// A server with no Stripe key, as every test tier and a developer's machine
// without one: the plan and usage still answer, Stripe's pages do not.
describe('billing on a server without Stripe', () => {
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaService;
  const users: string[] = [];

  beforeAll(async () => {
    ({ app, server } = await startApp());
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await deleteUsers(prisma, users);
    await app.close();
  });

  it('shows the plan, says billing is off, and answers 503 for checkout, the portal and the webhook', async () => {
    const { token, userId } = await registerAndLogin(server, 'billing-off');

    users.push(userId);

    const auth = { Authorization: `Bearer ${token}` };
    const { body } = await request(server)
      .get('/billing')
      .set(auth)
      .expect(200);

    expect(body.data).toMatchObject({ plan: 'FREE', billingEnabled: false });

    for (const path of [
      '/billing/checkout',
      '/billing/portal',
      '/billing/webhook',
    ]) {
      const { body: refused } = await request(server)
        .post(path)
        .set(auth)
        .expect(503);

      expect(refused.error.code).toBe('BILLING_DISABLED');
    }
  });
});
