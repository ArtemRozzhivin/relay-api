import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestingModule } from '@nestjs/testing';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { JobDeliveryModule } from '../../src/jobs/delivery/job-delivery.module.js';
import { JobQueues } from '../../src/jobs/delivery/job-queues.js';
import { QUEUES } from '../../src/jobs/delivery/job-queue.js';
import { createTestModule } from '../support/db.js';

// The API and the worker import this module rather than naming the queues
// themselves, so what it owes them is QUEUES, in full and each under its name.
describe('the job delivery module', () => {
  let moduleRef: TestingModule;

  beforeAll(async () => {
    moduleRef = await createTestModule({
      imports: [
        BullModule.forRoot({
          connection: { url: process.env.REDIS_URL },
          prefix: `delivery-test-${randomUUID()}`,
        }),
        JobDeliveryModule,
      ],
    });
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('reaches each queue of QUEUES by its name, the queue a processor of it is given', () => {
    const queues = moduleRef.get(JobQueues);

    expect(queues.all().map(([name]) => name)).toEqual([...QUEUES]);

    for (const name of QUEUES) {
      const queue = queues.named(name);

      expect(queue.name).toBe(name);
      expect(queue).toBe(moduleRef.get(getQueueToken(name)));
    }
  });
});
