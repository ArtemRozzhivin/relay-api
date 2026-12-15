import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import {
  DelayedError,
  RateLimitError,
  UnrecoverableError,
  type Job as QueueJob,
} from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { JobTransitionService } from '../jobs/engine/job-transition.service.js';
import { JobHandlerRegistry } from '../jobs/engine/job-handler.registry.js';
import {
  JobContextFactory,
  type ManagedJobContext,
} from '../jobs/engine/job-context.factory.js';
import type { Job, Prisma } from '../generated/prisma/client.js';
import {
  JobCancelledError,
  JobRateLimitedError,
} from '../jobs/engine/job-handler.js';
import { JobEventsPublisher } from '../jobs/events/job-events.publisher.js';
import {
  AI_QUEUE,
  JOBS_QUEUE,
  type JobMessage,
} from '../jobs/delivery/job-queue.js';
import { JobQueues } from '../jobs/delivery/job-queues.js';
import { AppError, TerminalJobError } from '../common/errors/app-error.js';
import { workerEnvSchema, type WorkerEnv } from '../config/env.schema.js';
import { describeError } from '../common/errors/describe-error.js';
import { JobMetrics, type AttemptOutcome } from './job-metrics.js';

// The HTTP filter's rule, applied to a job's error: only an AppError's message
// was written for the job's owner. Anything else — Prisma, S3, a socket — can
// name a table, the principal a bucket refused, or an internal address, so the
// owner is told only that it happened and where to point, and the worker's log
// keeps what. The correlation id is the id of the request that queued the
// attempt, a submit's or a re-drive's, which the owner already holds.
// A busy service's own words are ours, too: they name no table or address.
const ownerMessage = (error: unknown, correlationId: string) =>
  error instanceof AppError || error instanceof JobRateLimitedError
    ? error.message
    : `Internal error; the worker's log has it under correlationId ${correlationId}`;

// A busy service is no reason to give up, but one that stays busy — a model
// whose monthly quota is spent answers 429 until the month ends — must not
// hold a job, and pause its queue, for ever. Past this many hand-backs in one
// delivery, each further one counts as an attempt, and the job ends as any
// failure does. Twenty minutes of waiting at a Retry-After of a minute.
export const FREE_HAND_BACKS = 20;

// What a claim settles, carried to whichever ending the attempt reaches. Two
// numbers, two jobs: `number` counts against the retry budget and is what logs
// and errors show; `lease` is the ownership token every write carries. A
// re-drive resets the first and never the second.
interface Attempt {
  jobId: string;
  correlationId: string;
  number: number;
  maxAttempts: number;
  lease: number;
  lastAttempt: boolean;
  message: QueueJob<JobMessage>;
  token: string | undefined;
}

// What the queue is told once the attempt's transition is written.
type QueueAnswer =
  // The delivery is done; `result` is the job's, when it succeeded.
  | { answer: 'complete'; result?: Prisma.InputJsonValue }
  // Back to the queue at once, uncounted, for the next worker: a shutdown.
  | { answer: 'hand_back' }
  // Back to the head of a queue that waits first: a busy service.
  | { answer: 'rate_limited' }
  // Counted: retried after a backoff, unless it is an UnrecoverableError.
  | { answer: 'fail'; error: unknown };

// How an attempt ended: the outcome it is timed under, and the queue's answer.
interface Ending {
  outcome: AttemptOutcome;
  queue: QueueAnswer;
}

/**
 * Runs the jobs one queue delivers. Each queue has a subclass below, which
 * says which queue and how fast; everything a delivery goes through is here,
 * the same for both.
 */
@Injectable()
abstract class QueueProcessor extends WorkerHost implements OnModuleDestroy {
  // The subclass's name, so a line says which queue's processor wrote it.
  private readonly logger = new Logger(this.constructor.name);
  private readonly finalising = new Set<Promise<void>>();

  // Set when shutdown begins: from then on, every running handler is told to
  // stop at its next safe point.
  private stopping = false;

  constructor(
    private readonly transitions: JobTransitionService,
    private readonly handlers: JobHandlerRegistry,
    private readonly contexts: JobContextFactory,
    private readonly events: JobEventsPublisher,
    private readonly config: ConfigService<WorkerEnv, true>,
    private readonly metrics: JobMetrics,
    private readonly logContext: PinoLogger,
    private readonly queues: JobQueues,
  ) {
    super();
  }

  // Every line logged while the job runs carries its correlationId and id,
  // whoever logs it — this class, the handler, a transition — so a search for
  // the correlationId of a submit finds the runs it started (§12.1).
  process(message: QueueJob<JobMessage>, token?: string) {
    const { jobId, correlationId } = message.data;

    return this.logContext.runInContext(() => this.run(message, token), {
      bindings: { correlationId, jobId },
    });
  }

  private async run(message: QueueJob<JobMessage>, token?: string) {
    const { jobId, correlationId } = message.data;

    // Before the claim, not after: a retry scheduled after the cancel request,
    // or a redelivery after the worker running it died, would otherwise run the
    // handler again — and whatever it does before its first boundary is work
    // its owner asked not to happen.
    const cancelled = await this.transitions.cancelBeforeClaim(jobId);

    if (cancelled) {
      await this.events.jobUpdated(cancelled);
      this.logger.log(`Job ${jobId} cancelled before it ran`);

      return;
    }

    const claimed = await this.transitions.claim(jobId);

    if (!claimed) {
      this.logger.log(`Job ${jobId} is already finalised; nothing to do`);

      return;
    }

    const attempt: Attempt = {
      jobId,
      correlationId,
      number: claimed.attempts,
      maxAttempts: claimed.maxAttempts,
      lease: claimed.lease,
      // Decided once, here: the handler is told whether a failure now ends the
      // job, and endFailed() dead-letters by the same answer.
      lastAttempt: claimed.attempts >= claimed.maxAttempts,
      message,
      token,
    };

    // Known only from the claim: the type is on the row, the attempt is this
    // one. assign() throws outside a log context, so run() is process()'s alone.
    this.logContext.assign({ jobType: claimed.type, attempt: attempt.number });

    const endAttempt = this.metrics.startAttempt(claimed.type);
    // Until an ending is reached: a transition that throws leaves the attempt
    // with no outcome written, and the queue delivers the job again.
    let outcome: AttemptOutcome = 'unrecorded';

    await this.events.jobUpdated(claimed);

    this.logger.log(
      `Running job ${jobId} (${claimed.type}) attempt ${attempt.number}/${claimed.maxAttempts}`,
    );

    const context = this.contexts.create({
      jobId,
      userId: claimed.userId,
      attempt: attempt.number,
      lastAttempt: attempt.lastAttempt,
      lease: attempt.lease,
      progress: claimed.progress,
      checkpoint: claimed.checkpoint,
      stopping: () => this.stopping,
      pipelineId: claimed.pipelineId,
      failAfterFanOut: this.config.get('RELAY_FAULT_AFTER_FAN_OUT', {
        infer: true,
      }),
    });

    try {
      const ending = await this.runHandler(claimed, context, attempt);

      // Taken before the queue is told: a hand-back's move can throw, and the
      // row already says how the attempt ended.
      outcome = ending.outcome;

      return await this.tellQueue(attempt, ending.queue);
    } finally {
      endAttempt(outcome);
    }
  }

  // Runs the handler, then writes how the attempt ended: each ending below is
  // one transition, its event and its log line.
  private async runHandler(
    claimed: Job,
    context: ManagedJobContext,
    attempt: Attempt,
  ): Promise<Ending> {
    try {
      const result = await this.handlers.run(claimed, context);

      // Before the transition, not after: a handler may report without
      // awaiting, and a queued write that lands on a row this method has
      // already finished would be refused and lost — the job would finish
      // showing its second-to-last batch.
      await context.flush();

      // Awaited here, inside the try: a success that cannot be written fails
      // the attempt like any other error.
      return await this.endSucceeded(attempt, result);
    } catch (cause) {
      // Same reason as the success path, and it matters more here: a retry keeps
      // the progress of the attempt that failed.
      await context.flush();

      if (cause instanceof JobCancelledError) {
        return this.endStopped(attempt);
      }

      // Only a queue with a limiter can be paused: BullMQ reads the pause on
      // no other, so there the job would be handed straight back and ask the
      // busy service again at once. On such a queue it is an ordinary failure.
      if (cause instanceof JobRateLimitedError && this.worker.opts.limiter) {
        const waiting = await this.endRateLimited(attempt, cause);

        if (waiting) {
          return waiting;
        }
      }

      return this.endFailed(attempt, cause);
    }
  }

  private async endSucceeded(
    { jobId, lease, number }: Attempt,
    result: Prisma.InputJsonValue,
  ): Promise<Ending> {
    const succeeded = await this.transitions.succeed(jobId, lease, result);

    if (!succeeded) {
      this.logger.warn(
        `Job ${jobId} finished on attempt ${number} but that attempt no longer owns it`,
      );

      return { outcome: 'superseded', queue: { answer: 'complete', result } };
    }

    await this.events.jobUpdated(succeeded);
    this.logger.log(`Job ${jobId} succeeded on attempt ${number}`);

    return { outcome: 'succeeded', queue: { answer: 'complete', result } };
  }

  // The handler stopped at a safe point: its owner asked it to, the worker is
  // shutting down, or the attempt lost the job to another.
  private async endStopped({ jobId, lease, number }: Attempt): Promise<Ending> {
    const stopped = await this.transitions.cancel(jobId, lease);

    if (stopped) {
      await this.events.jobUpdated(stopped);
      this.logger.log(
        `Job ${jobId} cancelled at a safe point on attempt ${number}`,
      );

      return { outcome: 'cancelled', queue: { answer: 'complete' } };
    }

    const released = this.stopping
      ? await this.transitions.release(jobId, lease)
      : null;

    if (released) {
      await this.events.jobUpdated(released);
      this.logger.log(
        `Job ${jobId} handed back at a safe point for the next worker; attempt ${number} not counted`,
      );

      return { outcome: 'handed_back', queue: { answer: 'hand_back' } };
    }

    // shouldStop() is also true for an attempt that lost the job; the
    // attempt that holds it now is the one entitled to finish it.
    this.logger.warn(
      `Job ${jobId} stopped on attempt ${number}, which no longer owns it`,
    );

    // Complete, not failed: stopping when asked is the job doing what it was
    // told, so the queue records the delivery as complete and schedules
    // nothing.
    return { outcome: 'superseded', queue: { answer: 'complete' } };
  }

  // No ending once the free hand-backs are spent: the attempt then fails, and
  // counts, as any other.
  private async endRateLimited(
    { jobId, lease, number, message }: Attempt,
    { retryAfterMs }: JobRateLimitedError,
  ): Promise<Ending | null> {
    // The whole queue, not this job alone: every job on it would ask the
    // same busy service. Kept in Redis, so every worker waits.
    await this.queues.named(this.worker.name).rateLimit(retryAfterMs);

    // Every start of this delivery but this one and those that failed: its
    // hand-backs, and a stall or two. A re-drive is a new delivery, and
    // starts the count again.
    const handedBack = message.attemptsStarted - message.attemptsMade - 1;

    if (handedBack >= FREE_HAND_BACKS) {
      this.logger.warn(
        `Job ${jobId} has found a service busy ${handedBack + 1} times in this delivery; attempt ${number} counts`,
      );

      return null;
    }

    const released = await this.transitions.release(jobId, lease);

    if (!released) {
      this.logger.warn(
        `Job ${jobId} found a service busy on attempt ${number}, which no longer owns it`,
      );

      // Complete, as for a cancellation: whoever owns the job now has its own
      // delivery, and this one handed back would claim the job from them.
      return { outcome: 'superseded', queue: { answer: 'complete' } };
    }

    await this.events.jobUpdated(released);
    this.logger.warn(
      `Job ${jobId} found a service busy on attempt ${number}; its queue waits ${retryAfterMs} ms, and the attempt is not counted`,
    );

    return { outcome: 'rate_limited', queue: { answer: 'rate_limited' } };
  }

  private async endFailed(
    { jobId, correlationId, lease, number, maxAttempts, lastAttempt }: Attempt,
    cause: unknown,
  ): Promise<Ending> {
    const detail = describeError(cause);
    const reason = ownerMessage(cause, correlationId);

    const isTerminal =
      cause instanceof TerminalJobError || cause instanceof UnrecoverableError;

    if (isTerminal || lastAttempt) {
      const dead = await this.transitions.deadLetter(jobId, lease, {
        code: isTerminal ? 'TERMINAL_FAILURE' : 'ATTEMPTS_EXHAUSTED',
        ...(cause instanceof TerminalJobError && cause.reason
          ? { reason: cause.reason }
          : {}),
        message: reason,
        attempt: number,
      });

      if (dead) {
        await this.events.jobUpdated(dead);

        this.logger.error(
          `Job ${jobId} dead-lettered after ${number} attempt(s): ${detail}`,
        );
      } else {
        this.logger.warn(
          `Job ${jobId} failed on attempt ${number}, which no longer owns it; dead-letter skipped`,
        );
      }

      // Unrecoverable, so the queue's retries end where the row's did.
      return {
        outcome: dead ? 'dead_lettered' : 'superseded',
        queue: { answer: 'fail', error: new UnrecoverableError(reason) },
      };
    }

    const requeued = await this.transitions.requeueForRetry(jobId, lease, {
      code: 'ATTEMPT_FAILED',
      message: reason,
      attempt: number,
    });

    if (!requeued) {
      this.logger.warn(
        `Job ${jobId} failed on attempt ${number}, which no longer owns it; retry not scheduled`,
      );
    } else {
      await this.events.jobUpdated(requeued);

      this.logger.warn(
        `Job ${jobId} attempt ${number}/${maxAttempts} failed, will retry: ${detail}`,
      );
    }

    return {
      outcome: requeued ? 'retrying' : 'superseded',
      queue: { answer: 'fail', error: cause },
    };
  }

  // BullMQ reads the delivery's end from how process() ends: a return
  // completes it; anything thrown spends one of its attempts and waits out a
  // backoff, except DelayedError and RateLimitError, which put the entry back
  // without either.
  private async tellQueue({ message, token }: Attempt, queue: QueueAnswer) {
    switch (queue.answer) {
      case 'complete':
        return queue.result;
      case 'hand_back':
        await message.moveToDelayed(Date.now(), token);

        throw new DelayedError();
      case 'rate_limited':
        // At the head of the queue, which waits out the pause first.
        throw new RateLimitError();
      case 'fail':
        throw queue.error;
    }
  }

  // The queue can abandon a job without ever calling process(): past
  // maxStalledCount (default 1) it fails the job itself with "job stalled more
  // than allowable limit". 'failed' fires on every failed attempt, but
  // finishedOn is set only once the queue has stopped redelivering, so it is
  // the one signal that distinguishes "will retry" from "gave up".
  @OnWorkerEvent('failed')
  onFailed(message: QueueJob<JobMessage> | undefined, error: Error) {
    const { jobId, correlationId } = message?.data ?? {};

    if (!jobId || !correlationId || !message?.finishedOn) {
      return;
    }

    // Loses the event exactly as a worker killed before abandon() lands would,
    // so A5d can prove the sweep recovers the job. Never set in production.
    if (this.config.get('RELAY_FAULT_SKIP_ABANDON', { infer: true })) {
      return;
    }

    // Registered as a bare event listener, so nothing holds this promise or
    // waits for it on shutdown; tracking it is what makes onModuleDestroy able
    // to finish a dead-letter that is in flight when SIGTERM arrives. Outside
    // process() as well, so outside its log context: it opens its own.
    const task = this.logContext.runInContext(
      () => this.finalise(jobId, correlationId, error),
      { bindings: { correlationId, jobId } },
    );

    this.finalising.add(task);
    void task.finally(() => this.finalising.delete(task));
  }

  private async finalise(jobId: string, correlationId: string, error: Error) {
    try {
      const abandoned = await this.transitions.abandon(jobId, {
        code: 'DELIVERY_ABANDONED',
        // Either BullMQ's own — a stall past the limit — or one process()
        // threw with a message already made safe. Anything else is what
        // process() threw before it could catch it: a refused claim, say.
        message:
          error instanceof UnrecoverableError
            ? error.message
            : ownerMessage(error, correlationId),
      });

      if (abandoned) {
        await this.events.jobUpdated(abandoned);

        this.logger.error(
          `Job ${jobId} dead-lettered: the queue stopped redelivering it (${error.message})`,
        );
      }
    } catch (cause) {
      this.logger.error(
        `Job ${jobId} was abandoned by the queue and could not be finalised: ${describeError(cause)}`,
      );
    }
  }

  // Drained here, not in @nestjs/bullmq's own onApplicationShutdown: Nest runs
  // every module's onModuleDestroy first, and those close the S3 client and
  // Redis that a running job is still using. This module is the root, so its
  // hook runs before theirs.
  async onModuleDestroy() {
    this.stopping = true;
    await this.worker.close();
    await Promise.allSettled(this.finalising);
  }

  // Given only the queue entry's id, so the entry is read for the ids to log
  // under: a stall is the line a search for a lost run most needs. Logged
  // without them if the entry cannot be read, never not at all.
  @OnWorkerEvent('stalled')
  async onStalled(entryId: string) {
    const entry = await this.queues
      .named(this.worker.name)
      .getJob(entryId)
      .catch(() => undefined);
    const { jobId, correlationId } = entry?.data ?? {};

    this.logContext.runInContext(
      () =>
        this.logger.warn(
          `Job ${jobId ?? entryId} stalled; the queue will redeliver it or abandon it`,
        ),
      { bindings: { correlationId, jobId } },
    );
  }
}

// Read as this module loads, before ConfigModule has started: load-env.ts has
// put .env into the environment by then. Parsed by the env schema, so each has
// the default and bounds ConfigModule then checks it against.
const { shape } = workerEnvSchema;

@Processor(JOBS_QUEUE, {
  concurrency: shape.WORKER_CONCURRENCY.parse(process.env.WORKER_CONCURRENCY),
})
export class JobsProcessor extends QueueProcessor {}

// The limiter is the provider's rate limit. BullMQ keeps it in Redis for the
// whole queue, so more workers do not raise it; the concurrency is per worker.
@Processor(AI_QUEUE, {
  concurrency: shape.AI_WORKER_CONCURRENCY.parse(
    process.env.AI_WORKER_CONCURRENCY,
  ),
  limiter: {
    max: shape.AI_QUEUE_LIMIT_MAX.parse(process.env.AI_QUEUE_LIMIT_MAX),
    duration: shape.AI_QUEUE_LIMIT_DURATION_MS.parse(
      process.env.AI_QUEUE_LIMIT_DURATION_MS,
    ),
  },
})
export class AiJobsProcessor extends QueueProcessor {}
