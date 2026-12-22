import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Registry } from '@prometheus-io/client';
import request from 'supertest';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { startApp, trackedAccounts } from '../support/http.js';
import { samples, sum } from '../support/metrics.js';

const ALLOWED = 'https://dashboard.example';

// Before the imports above run: AppModule validates its configuration as it
// loads. The test sends from loopback, so with that trusted as the proxy every
// request names its own address — and no test spends another's limit.
vi.hoisted(() => {
  vi.stubEnv('RATE_LIMITS', 'true');
  vi.stubEnv('TRUST_PROXY', 'loopback');
  vi.stubEnv('CORS_ORIGINS', 'https://dashboard.example');
});

let last = 0;
// A fresh address from a block reserved for documentation (RFC 5737).
const newAddress = () => `198.51.100.${++last}`;

describe('rate limits', () => {
  let app: INestApplication;
  let server: Server;
  let alice: string;
  let bob: string;
  const accounts = trackedAccounts('rl', () => server);

  const register = async (label: string) =>
    (await accounts.register(label)).token;

  beforeAll(async () => {
    ({ app, server } = await startApp());
    alice = await register('alice');
    bob = await register('bob');
  });

  afterAll(async () => {
    await accounts.deleteAll(app.get(PrismaService));
    await app.close();
    vi.unstubAllEnvs();
  });

  const expectRefused = (res: request.Response, window: number) => {
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(res.body.requestId).toBe(res.headers['x-request-id']);

    const retryAfter = Number(res.headers['retry-after']);

    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(window);
    // Readable from a dashboard, which has to know when to try again.
    expect(res.headers['access-control-expose-headers']).toContain(
      'Retry-After',
    );
  };

  // An empty body is refused by validation — after the limiter has counted
  // it, and before any password is hashed or account made.
  it.each([
    { route: '/auth/login', limit: 10, window: 60 },
    { route: '/auth/register', limit: 5, window: 3600 },
    { route: '/auth/refresh', limit: 60, window: 60 },
  ])(
    'allows $limit requests to $route per address',
    async ({ route, limit, window }) => {
      const from = newAddress();
      const send = (address = from) =>
        request(server)
          .post(route)
          .set('X-Forwarded-For', address)
          .set('Origin', ALLOWED)
          .send({});

      for (let i = 0; i < limit; i++) {
        expect((await send()).status).toBe(400);
      }

      expectRefused(await send(), window);
      expect((await send(newAddress())).status).toBe(400);
    },
  );

  it.each<{
    route: string;
    method?: 'get' | 'post';
    path: () => string;
    limit: number;
    allowed: number;
  }>([
    // Refused for its missing Idempotency-Key, so no job is made.
    { route: 'POST /jobs', path: () => '/jobs', limit: 60, allowed: 400 },
    { route: 'POST /uploads', path: () => '/uploads', limit: 10, allowed: 200 },
    // Refused for a page size it does not take, so no catalog is read.
    {
      route: 'GET /products/export',
      method: 'get',
      path: () => '/products/export?limit=1',
      limit: 10,
      allowed: 400,
    },
    // A different job each time, all counted against the one route; none is
    // the caller's to re-drive.
    {
      route: 'POST /jobs/:id/retry',
      path: () => `/jobs/${randomUUID()}/retry`,
      limit: 60,
      allowed: 404,
    },
    // Refused for its empty filter, so nothing is re-driven.
    {
      route: 'POST /jobs/retry',
      path: () => '/jobs/retry',
      limit: 10,
      allowed: 400,
    },
  ])(
    'allows $limit requests to $route per account, from any address',
    async ({ method = 'post', path, limit, allowed }) => {
      const send = (token: string, from: string) => {
        const sent = request(server)
          [method](path())
          .set('Authorization', `Bearer ${token}`)
          .set('X-Forwarded-For', from)
          .set('Origin', ALLOWED);

        return method === 'post' ? sent.send({}) : sent;
      };

      for (let i = 0; i < limit; i++) {
        expect((await send(alice, newAddress())).status).toBe(allowed);
      }

      const from = newAddress();

      expectRefused(await send(alice, from), 60);
      expect((await send(bob, from)).status).toBe(allowed);
    },
  );

  it('allows 300 requests a minute to a route with no limit of its own', async () => {
    const from = newAddress();
    const get = (path: string) =>
      request(server)
        .get(path)
        .set('X-Forwarded-For', from)
        .set('Origin', ALLOWED);

    for (let i = 0; i < 300; i++) {
      expect((await get('/health')).status).toBe(200);
    }

    expectRefused(await get('/health'), 60);
    // Counted per route: the same address still reaches another.
    expect((await get('/ready')).status).toBe(200);
  });

  // The dashboard counts dead letters on every visit to its Failed jobs
  // page. A read, so the baseline, as the list has: counting must leave the
  // re-drive its ten a minute for re-driving.
  it("counts dead letters at the baseline, apart from the re-drive's ten", async () => {
    const token = await register('counts');
    const from = newAddress();
    const send = (sent: request.Test) =>
      sent
        .set('Authorization', `Bearer ${token}`)
        .set('X-Forwarded-For', from)
        .set('Origin', ALLOWED);
    const count = () => send(request(server).get('/jobs/dead-letters/counts'));
    const dryRun = () =>
      send(request(server).post('/jobs/retry')).send({
        type: 'MOCK',
        dryRun: true,
      });

    for (let i = 0; i < 300; i++) {
      expect((await count()).status).toBe(200);
    }

    expectRefused(await count(), 60);

    for (let i = 0; i < 10; i++) {
      expect((await dryRun()).status).toBe(202);
    }

    expectRefused(await dryRun(), 60);
  });

  it('counts the refusals by route in the metrics', async () => {
    const registry = app.get(Registry);
    const refused = async () =>
      sum(
        samples(
          await registry.metrics(),
          'relay_http_request_duration_seconds_count',
          { method: 'POST', route: '/auth/login', status: '429' },
        ),
      );
    const before = await refused();
    const from = newAddress();

    for (let i = 0; i <= 10; i++) {
      await request(server)
        .post('/auth/login')
        .set('X-Forwarded-For', from)
        .send({});
    }

    expect(await refused()).toBe(before + 1);
  });
});
