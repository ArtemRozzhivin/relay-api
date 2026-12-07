import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { deleteUsers } from '../support/db.js';
import { startApp } from '../support/http.js';

describe('an account’s email', () => {
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaService;
  const users: string[] = [];
  const password = 'password123';

  beforeAll(async () => {
    ({ app, server } = await startApp());
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await deleteUsers(prisma, users);
    await app.close();
  });

  // One mailbox, however its owner types it, so one account.
  it('is one account in any case', async () => {
    const local = `Auth-Case-${randomUUID()}`;

    const registered = await request(server)
      .post('/auth/register')
      .send({ email: `${local}@Example.COM`, password })
      .expect(201);

    users.push(registered.body.data.id);
    expect(registered.body.data.email).toBe(
      `${local.toLowerCase()}@example.com`,
    );

    const login = await request(server)
      .post('/auth/login')
      .send({ email: `${local.toUpperCase()}@EXAMPLE.COM`, password })
      .expect(200);

    expect(login.body.data.user.id).toBe(registered.body.data.id);

    const again = await request(server)
      .post('/auth/register')
      .send({ email: `${local.toLowerCase()}@example.com`, password })
      .expect(409);

    expect(again.body.error.code).toBe('EMAIL_ALREADY_REGISTERED');
  });

  // What keeps a write that skips the schema, a script or a later route,
  // from storing a second spelling.
  it('cannot be stored in any case but lower', async () => {
    await expect(
      prisma.user.create({
        data: {
          email: `Auth-Check-${randomUUID()}@example.com`,
          passwordHash: 'not-a-real-hash',
        },
      }),
    ).rejects.toThrow(/User_email_lower_case/);
  });
});
