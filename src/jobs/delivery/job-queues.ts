import type { Queue } from 'bullmq';
import type { JobMessage } from './job-queue.js';

/** Every queue a job can be delivered through, by name. */
export class JobQueues {
  private readonly byName: ReadonlyMap<string, Queue<JobMessage>>;

  /** Built by `JobDeliveryModule`, one entry for each of `QUEUES`. */
  constructor(queues: Iterable<readonly [string, Queue<JobMessage>]>) {
    this.byName = new Map(queues);
  }

  /**
   * @throws when no queue has that name: an outbox row written by a deploy
   * that knew a queue this one does not.
   */
  named(name: string) {
    const queue = this.byName.get(name);

    if (!queue) {
      throw new Error(`No queue is named ${name}`);
    }

    return queue;
  }

  all() {
    return [...this.byName];
  }
}
