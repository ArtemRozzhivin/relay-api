import { Registry } from '@prometheus-io/client';
import { describe, expect, it } from 'vitest';
import type { PrismaService } from './prisma.service.js';
import { DatabasePoolMetrics } from './database-pool-metrics.js';

// pg's counters: every connection open, those no query holds, and the
// queries queued for one.
const withPool = (pool: {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}) => {
  const registry = new Registry();

  new DatabasePoolMetrics(registry, { pool } as unknown as PrismaService);

  return registry;
};

const scrape = async (registry: Registry, name: string) => {
  await registry.metrics();

  const { values } = await registry.getSingleMetric(name)!.get();

  return values.map(({ labels, value }) => ({ labels, value }));
};

describe('DatabasePoolMetrics', () => {
  it('splits the open connections into busy and idle', async () => {
    const registry = withPool({ totalCount: 7, idleCount: 3, waitingCount: 0 });

    expect(await scrape(registry, 'relay_db_pool_connections')).toEqual([
      { labels: { state: 'busy' }, value: 4 },
      { labels: { state: 'idle' }, value: 3 },
    ]);
  });

  it('counts the queries waiting for a connection', async () => {
    const registry = withPool({
      totalCount: 10,
      idleCount: 0,
      waitingCount: 6,
    });

    expect(await scrape(registry, 'relay_db_pool_waiting')).toEqual([
      { labels: {}, value: 6 },
    ]);
  });

  it('reads the pool at each scrape, not once', async () => {
    const pool = { totalCount: 2, idleCount: 2, waitingCount: 0 };
    const registry = withPool(pool);

    await scrape(registry, 'relay_db_pool_waiting');
    Object.assign(pool, { totalCount: 10, idleCount: 0, waitingCount: 3 });

    expect(await scrape(registry, 'relay_db_pool_connections')).toEqual([
      { labels: { state: 'busy' }, value: 10 },
      { labels: { state: 'idle' }, value: 0 },
    ]);
    expect(await scrape(registry, 'relay_db_pool_waiting')).toEqual([
      { labels: {}, value: 3 },
    ]);
  });
});
