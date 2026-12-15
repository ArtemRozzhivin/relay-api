import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { Job } from '../../generated/prisma/client.js';
import { JobEventsPublisher } from '../events/job-events.publisher.js';
import { jobOptions, queueFor } from './job-queue.js';
import { JobQueues } from './job-queues.js';

/**
 * The direct path (§4.5), for every route that accepts work: a submit, a
 * re-drive and a pipeline's start.
 */
@Injectable()
export class JobPublisher {
  private readonly logger = new Logger(JobPublisher.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: JobQueues,
    private readonly events: JobEventsPublisher,
  ) {}

  /**
   * Enqueues a job whose outbox row has just committed, at once rather than on
   * the relay's next tick, marks the row published and tells the job's owner.
   * Should anything here fail, the row stays unpublished and the relay
   * delivers it instead.
   */
  async publishNow(job: Job, outboxId: bigint, correlationId: string) {
    await this.queues
      .named(queueFor(job.type))
      .add(
        job.type,
        { jobId: job.id, correlationId },
        jobOptions(job.id, outboxId, job.maxAttempts),
      );

    this.logger.log(`Enqueued job ${job.id} (${job.type})`);

    // `publishedAt: null` in the filter: the relay may have published this
    // row in the meantime, and its stamp is the one to keep.
    await this.prisma.outbox.updateMany({
      where: { id: outboxId, publishedAt: null },
      data: { publishedAt: new Date() },
    });

    await this.events.jobUpdated(job);
  }
}
