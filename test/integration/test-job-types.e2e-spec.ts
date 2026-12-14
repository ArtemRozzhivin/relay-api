import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { deleteUsers } from '../support/db.js';

// The API as production runs it: TEST_JOB_TYPES unset. This tier switches it
// on for every other file, and the API reads it as jobs.schema.ts loads, so the
// app here is loaded afresh, after the switch is unset.
describe('the test job types, switched off', () => {
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaClient;
  let token: string;
  const users: string[] = [];

  beforeAll(async () => {
    vi.stubEnv('TEST_JOB_TYPES', undefined);
    vi.resetModules();

    const { startApp, registerAndLogin } = await import('../support/http.js');
    const { PrismaService } =
      await import('../../src/prisma/prisma.service.js');

    ({ app, server } = await startApp());
    prisma = app.get(PrismaService);

    const account = await registerAndLogin(server, 'test-types-off');

    users.push(account.userId);
    token = account.token;
  });

  afterAll(async () => {
    await deleteUsers(prisma, users);
    await app.close();
    vi.unstubAllEnvs();
  });

  it.each([
    ['MOCK', { durationMs: 10 }],
    ['CHARGE', { amountCents: 100, reference: 'inv-1' }],
  ])('refuses a %s submit as an unknown type', async (type, payload) => {
    const { body } = await request(server)
      .post('/jobs')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ type, payload })
      .expect(400);

    expect(body.error.code).toBe('VALIDATION_FAILED');
  });

  it('does not filter by them', async () => {
    await request(server)
      .get('/jobs?type=MOCK')
      .set('Authorization', `Bearer ${token}`)
      .expect(400);

    await request(server)
      .get('/jobs?type=image.process')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
  });

  it('leaves them out of /docs', async () => {
    const { text } = await request(server)
      .get('/docs/openapi.json')
      .expect(200);

    expect(text).not.toMatch(/"(MOCK|CHARGE)"/);
    expect(text).toMatch(/"image\.process"/);
  });
});
