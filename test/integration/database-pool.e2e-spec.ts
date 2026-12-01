import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestingModule } from '@nestjs/testing';
import { PrismaModule } from '../../src/prisma/prisma.module.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createTestModule } from '../support/db.js';

// PrismaService builds the pool its metrics read. The adapter adopts a pool
// only if it is pg's own Pool class; anything else it takes for settings and
// builds a pool of its own, which the metrics would never see.
describe('the database pool', () => {
  const POOL_MAX = 3;
  let moduleRef: TestingModule;
  let prisma: PrismaService;

  // Each holds a connection for its whole sleep. A value, not pg_sleep's own
  // void, which Prisma cannot read back.
  const holdConnections = (count: number) =>
    Promise.all(
      Array.from(
        { length: count },
        () => prisma.$queryRaw`SELECT 1 AS slept FROM pg_sleep(0.3)`,
      ),
    );

  beforeAll(async () => {
    process.env.DATABASE_POOL_MAX = String(POOL_MAX);
    moduleRef = await createTestModule({ imports: [PrismaModule] });
    prisma = moduleRef.get(PrismaService);
  });

  afterAll(async () => {
    delete process.env.DATABASE_POOL_MAX;
    await moduleRef?.close();
  });

  it('is the one Prisma queries on', async () => {
    await holdConnections(2);

    expect(prisma.pool.totalCount).toBeGreaterThanOrEqual(2);
  });

  it('opens at most DATABASE_POOL_MAX connections, and queues the queries past it', async () => {
    const held = holdConnections(POOL_MAX * 2);

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(prisma.pool.totalCount).toBe(POOL_MAX);
    expect(prisma.pool.waitingCount).toBe(POOL_MAX);

    await held;

    expect(prisma.pool.waitingCount).toBe(0);
  });

  it('is ended when the process shuts down, not left holding connections', async () => {
    const other = await createTestModule({ imports: [PrismaModule] });
    const { pool } = other.get(PrismaService);

    await other.get(PrismaService).$queryRaw`SELECT 1`;
    await other.close();

    expect(pool.ended).toBe(true);
  });
});
