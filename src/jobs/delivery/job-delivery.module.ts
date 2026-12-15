import { Module } from '@nestjs/common';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { QUEUES, type JobMessage } from './job-queue.js';
import { JobQueues } from './job-queues.js';

const queues = BullModule.registerQueue(...QUEUES.map((name) => ({ name })));

/**
 * The job queues, and {@link JobQueues} over them, built from {@link QUEUES}
 * alone: a queue added there is registered in the API and the worker both,
 * and reachable by name from each. The importing root provides
 * `BullModule.forRoot`, whose connection they use.
 */
@Module({
  imports: [queues],
  providers: [
    {
      provide: JobQueues,
      inject: QUEUES.map((name) => getQueueToken(name)),
      useFactory: (...registered: Queue<JobMessage>[]) =>
        new JobQueues(QUEUES.map((name, at) => [name, registered[at]])),
    },
  ],
  // The queues themselves too: a processor finds its queue's options there.
  exports: [JobQueues, queues],
})
export class JobDeliveryModule {}
