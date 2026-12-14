import { Logger, type OnModuleDestroy } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job as QueueJob } from 'bullmq';
import {
  BILLING_QUEUE,
  type BillingMessage,
} from '../billing/billing-queue.js';
import { BillingSyncService } from '../billing/billing-sync.service.js';
import { describeError } from '../common/errors/describe-error.js';

/** Syncs the accounts Stripe's events name, one event per entry (BILLING_SPEC B4.4). */
@Processor(BILLING_QUEUE)
export class BillingProcessor extends WorkerHost implements OnModuleDestroy {
  private readonly logger = new Logger(BillingProcessor.name);

  constructor(private readonly billing: BillingSyncService) {
    super();
  }

  process(entry: QueueJob<BillingMessage>) {
    return this.billing.sync(entry.data.stripeEventId);
  }

  @OnWorkerEvent('failed')
  onFailed(entry: QueueJob<BillingMessage> | undefined, error: Error) {
    if (entry === undefined) {
      return;
    }

    const attempts = entry.opts.attempts ?? 1;
    const what = `Stripe event ${entry.data.stripeEventId} could not be synced (attempt ${entry.attemptsMade} of ${attempts}): ${describeError(error)}`;

    if (entry.attemptsMade < attempts) {
      this.logger.warn(what);

      return;
    }

    // Stripe had its 200 when the event was queued, so it will not deliver
    // it again by itself.
    this.logger.error(
      `${what}. Given up: resend the event from Stripe's dashboard, or the customer's next event will sync the account`,
    );
  }

  // Closed here, as the jobs' processors close theirs: this provider is the
  // root module's, so its hook runs before Prisma's disconnects.
  async onModuleDestroy() {
    await this.worker.close();
  }
}
