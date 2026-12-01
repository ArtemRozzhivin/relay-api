import { Injectable } from '@nestjs/common';
import { Gauge, Registry } from '@prometheus-io/client';
import { PrismaService } from './prisma.service.js';

/**
 * This process's database connections, read whenever Prometheus scrapes:
 * those a query holds, those idle, and the queries waiting because none is
 * free. Waiting queries mean the pool, not Postgres, is the limit.
 *
 * Exported by every process under its own `role`: each holds a pool of its
 * own, of `DATABASE_POOL_MAX`.
 */
@Injectable()
export class DatabasePoolMetrics {
  private readonly connections: Gauge<'state'>;
  private readonly waiting: Gauge;

  constructor(
    registry: Registry,
    private readonly prisma: PrismaService,
  ) {
    this.connections = new Gauge({
      name: 'relay_db_pool_connections',
      help: "This process's database connections, by whether a query holds one (busy) or not (idle)",
      labelNames: ['state'],
      registers: [registry],
      collect: () => this.readConnections(),
    });

    this.waiting = new Gauge({
      name: 'relay_db_pool_waiting',
      help: 'Queries in this process waiting for a database connection, all of them busy',
      registers: [registry],
      collect: () => this.waiting.set(this.prisma.pool.waitingCount),
    });
  }

  private readConnections() {
    const { totalCount, idleCount } = this.prisma.pool;

    this.connections.set({ state: 'busy' }, totalCount - idleCount);
    this.connections.set({ state: 'idle' }, idleCount);
  }
}
