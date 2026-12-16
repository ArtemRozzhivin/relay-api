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

describe('changing the password', () => {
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

  const logIn = (email: string, withPassword: string) =>
    request(server).post('/auth/login').send({ email, password: withPassword });

  const signUp = async () => {
    const email = `auth-password-${randomUUID()}@example.com`;
    const { body: registered } = await request(server)
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    users.push(registered.data.id);

    const { body } = await logIn(email, password).expect(200);

    return {
      email,
      userId: registered.data.id as string,
      accessToken: body.data.accessToken as string,
      refreshToken: body.data.refreshToken as string,
    };
  };

  const change = (accessToken: string, body: object) =>
    request(server)
      .post('/auth/password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send(body);

  const renew = (refreshToken: string) =>
    request(server).post('/auth/refresh').send({ refreshToken });

  it('takes the new password from then on, and keeps this client signed in', async () => {
    const session = await signUp();

    const { body } = await change(session.accessToken, {
      currentPassword: password,
      newPassword: 'a-new-password',
    }).expect(200);

    expect(body.data.user).toMatchObject({
      id: session.userId,
      email: session.email,
    });
    await request(server)
      .get('/auth/me')
      .set('Authorization', `Bearer ${body.data.accessToken}`)
      .expect(200);
    await renew(body.data.refreshToken).expect(200);

    const refused = await logIn(session.email, password).expect(401);

    expect(refused.body.error.code).toBe('INVALID_CREDENTIALS');
    await logIn(session.email, 'a-new-password').expect(200);
  });

  // A password changed because it leaked must not leave the leak signed in.
  it('ends every other session, on every device', async () => {
    const session = await signUp();
    const elsewhere = (await logIn(session.email, password).expect(200)).body
      .data.refreshToken as string;

    await change(session.accessToken, {
      currentPassword: password,
      newPassword: 'a-new-password',
    }).expect(200);

    for (const refreshToken of [elsewhere, session.refreshToken]) {
      const { body } = await renew(refreshToken).expect(401);

      expect(body.error.code).toBe('INVALID_REFRESH_TOKEN');
    }
  });

  it('changes nothing for a wrong current password, and answers 403, not 401', async () => {
    const session = await signUp();

    const { body } = await change(session.accessToken, {
      currentPassword: 'not-the-password',
      newPassword: 'a-new-password',
    }).expect(403);

    expect(body.error.code).toBe('WRONG_PASSWORD');
    await logIn(session.email, password).expect(200);
    await renew(session.refreshToken).expect(200);
  });

  it('holds a new password to the register rule, and is a session’s alone', async () => {
    const session = await signUp();

    await change(session.accessToken, {
      currentPassword: password,
      newPassword: 'short',
    }).expect(400);
    await change(session.accessToken, { newPassword: 'a-new-password' }).expect(
      400,
    );
    await request(server)
      .post('/auth/password')
      .send({ currentPassword: password, newPassword: 'a-new-password' })
      .expect(401);

    const { body: made } = await request(server)
      .post('/api-keys')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ name: 'Script', scopes: ['read', 'write'] })
      .expect(201);
    const { body } = await change(made.data.key, {
      currentPassword: password,
      newPassword: 'a-new-password',
    }).expect(403);

    expect(body.error.code).toBe('API_KEY_NOT_ALLOWED');
    await logIn(session.email, password).expect(200);
  });

  // Both read the old password before either writes; the write that finds it
  // already replaced is refused, so one new password holds and one answer
  // says so.
  it('lets one of two racing changes win, and tells the other', async () => {
    const session = await signUp();

    const answers = await Promise.all(
      ['first-new-password', 'second-new-password'].map((newPassword) =>
        change(session.accessToken, { currentPassword: password, newPassword }),
      ),
    );

    expect(answers.map(({ status }) => status).sort()).toEqual([200, 403]);

    const won = answers[0]!.status === 200 ? 'first' : 'second';
    const lost = won === 'first' ? 'second' : 'first';

    await logIn(session.email, `${won}-new-password`).expect(200);
    await logIn(session.email, `${lost}-new-password`).expect(401);
  });
});
