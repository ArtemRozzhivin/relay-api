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

describe('a session’s account', () => {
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

  const signUp = async () => {
    const email = `auth-me-${randomUUID()}@example.com`;
    const { body: registered } = await request(server)
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    users.push(registered.data.id);

    const { body } = await request(server)
      .post('/auth/login')
      .send({ email, password })
      .expect(200);

    return body.data as {
      user: { id: string; email: string };
      accessToken: string;
      refreshToken: string;
    };
  };

  // A dashboard that reloads holds only its refresh token: the answer that
  // renews the session is the one that says whose it is.
  it('comes with a renewed session, as with a login', async () => {
    const session = await signUp();

    const { body } = await request(server)
      .post('/auth/refresh')
      .send({ refreshToken: session.refreshToken })
      .expect(200);

    expect(body.data.user).toEqual(session.user);
    expect(body.data.accessToken).toEqual(expect.any(String));
    expect(body.data.refreshToken).not.toBe(session.refreshToken);
  });

  it('is read now, so a role changed since login shows before the token has it', async () => {
    const session = await signUp();
    const auth = { Authorization: `Bearer ${session.accessToken}` };

    const before = await request(server).get('/auth/me').set(auth).expect(200);

    expect(before.body.data).toEqual(session.user);

    await prisma.user.update({
      where: { id: session.user.id },
      data: { role: 'ADMIN' },
    });

    const after = await request(server).get('/auth/me').set(auth).expect(200);

    expect(after.body.data).toMatchObject({
      id: session.user.id,
      role: 'ADMIN',
    });
  });

  it('is a session’s alone: no answer without one, nor to an API key', async () => {
    const session = await signUp();

    await request(server).get('/auth/me').expect(401);

    const { body: made } = await request(server)
      .post('/api-keys')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ name: 'Script', scopes: ['read', 'write'] })
      .expect(201);

    const { body } = await request(server)
      .get('/auth/me')
      .set('Authorization', `Bearer ${made.data.key}`)
      .expect(403);

    expect(body.error.code).toBe('API_KEY_NOT_ALLOWED');
  });
});
