import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { APP_OPTIONS, configureApp } from '../../src/configure-app.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { deleteUsers } from './db.js';

const PASSWORD = 'password123';

/**
 * The API's whole `AppModule`, behind the edge `main.ts` gives it, listening on
 * a free port.
 *
 * `listen()`, not `init()`: against a server that is not already listening,
 * supertest binds and closes a port per request, and two concurrent requests
 * then race on the same server object and surface as ECONNRESET.
 *
 * @param override adjusts the module before it compiles: stands a fake in
 * for Stripe, say.
 */
export const startApp = async (
  override: (builder: TestingModuleBuilder) => TestingModuleBuilder = (
    builder,
  ) => builder,
) => {
  const moduleRef = await override(
    Test.createTestingModule({ imports: [AppModule] }),
  ).compile();
  const app =
    moduleRef.createNestApplication<NestExpressApplication>(APP_OPTIONS);

  configureApp(app);
  await app.listen(0);

  return { app, server: app.getHttpServer() as Server };
};

/**
 * A new account, registered and logged in over HTTP the way a client does.
 *
 * @param label names the test in the email, so a leftover row says where it
 * came from.
 * @returns its access token, user id and email.
 */
export const registerAndLogin = async (server: Server, label: string) => {
  const email = `${label}-${randomUUID()}@example.com`;

  await request(server)
    .post('/auth/register')
    .send({ email, password: PASSWORD })
    .expect(201);

  const { body } = await request(server)
    .post('/auth/login')
    .send({ email, password: PASSWORD })
    .expect(200);

  return {
    token: body.data.accessToken as string,
    userId: body.data.user.id as string,
    email,
  };
};

/**
 * The accounts a spec registers, each remembered so that one call deletes them
 * all, with everything they own, once the spec is done.
 *
 * @param prefix names the spec in each email, so a leftover row says where it
 * came from.
 * @param server read as each account registers: the app starts in `beforeAll`,
 * after this is called.
 */
export const trackedAccounts = (prefix: string, server: () => Server) => {
  const ids: string[] = [];

  return {
    /** A new account, registered and logged in: its token, id and email. */
    register: async (label: string) => {
      const account = await registerAndLogin(server(), `${prefix}-${label}`);

      ids.push(account.userId);

      return account;
    },
    /** Deletes every account registered so far. */
    deleteAll: (prisma: PrismaClient) => deleteUsers(prisma, ids.splice(0)),
  };
};

/**
 * Logs an account in again: the token carries the role the account had at
 * login, so a test that promotes one needs a new token.
 */
export const logIn = async (server: Server, email: string) => {
  const { body } = await request(server)
    .post('/auth/login')
    .send({ email, password: PASSWORD })
    .expect(200);

  return body.data.accessToken as string;
};
