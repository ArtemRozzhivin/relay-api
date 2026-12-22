import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Job, Pipeline } from '../../generated/prisma/client.js';
import type {
  JobStatus,
  PipelineStatus,
} from '../../generated/prisma/enums.js';
import {
  PROCESSED_PATH,
  toStoredProgress,
  type JobProgress,
} from './job-progress.js';
import type { AttemptFailedError, DeadLetterError } from './job-error-codes.js';
import type { ModelUsage, PipelineBatch } from './job-context.js';
import { outboxEntry } from '../delivery/job-queue.js';
import {
  handedOnKey,
  pipelineKey,
  type PipelineStage,
} from './pipeline-keys.js';
import { UNFINISHED_STATUSES } from './job-statuses.js';
import { chunked } from '../../common/collections/chunked.js';
import { addToDaySpend } from '../../billing/ai-allowance.service.js';

const FINISHED: ReadonlySet<unknown> = new Set<JobStatus>([
  'SUCCEEDED',
  'DEAD_LETTERED',
  'CANCELLED',
]);

// Thrown inside a checkpoint's transaction only to roll it back; never escapes.
class CheckpointRefused extends Error {}

// What a re-drive resets, shared by the single and bulk forms so they cannot
// drift: a job re-driven one way must look exactly like one re-driven the other.
// `checkpoint` is deliberately absent: a re-drive resumes where the work got to
// (D26), and only a restart asked for by name clears it.
const REDRIVE_RESET = {
  status: 'QUEUED',
  // A fresh retry budget. `lease` is deliberately left alone: it is the
  // ownership token, and resetting it would hand the next claim a number a
  // worker from the previous life may still hold.
  attempts: 0,
  error: Prisma.DbNull,
  result: Prisma.DbNull,
  // Cleared because the next run reports its own: a resumed import starts by
  // reporting its checkpoint, and a restarted one would otherwise show 19 500
  // of 20 000 on a job that has done nothing yet.
  progress: Prisma.DbNull,
  // Nor is the model usage: what earlier lives spent was spent.
  //
  // An operator re-driving a job is asking for it to run again, so a
  // cancellation requested during its previous life must not stop it at the
  // first boundary.
  cancelRequested: false,
  startedAt: null,
  finishedAt: null,
} satisfies Prisma.JobUpdateManyMutationInput;

// Postgres binds at most 65 535 parameters a statement, and a job row binds
// about ten.
const INSERT_CHUNK = 1000;

// A 50 MB file can fan out into tens of thousands of batches, written in one
// transaction so a retry finds all of them or none: far past Prisma's default
// of 5 s.
const FAN_OUT_TIMEOUT_MS = 60_000;

/**
 * The transaction a finish runs in when the caller's is not one: Prisma's
 * defaults, written out because they bound how long after its `finishedAt` a
 * finish can commit. The time is stamped before the transaction even has a
 * connection, so it may wait `maxWait` for one, then run for `timeout` before
 * Prisma rolls it back. `GET /jobs/dead-letters/counts` reads both for
 * `settledBefore` (D39).
 */
export const FINISH_TRANSACTION = { maxWait: 2000, timeout: 5000 } as const;

interface FanningOut {
  userId: string;
  correlationId: string;
  pipelineId: string | null;
  pendingInPipeline: boolean;
  idempotencyKey: string | null;
}

interface MoveOptions {
  client?: Prisma.TransactionClient;
  where?: Prisma.JobWhereInput;
}

@Injectable()
export class JobTransitionService {
  constructor(private readonly prisma: PrismaService) {}

  private async move(
    jobId: string,
    from: JobStatus[],
    data: Prisma.JobUpdateManyMutationInput,
    options: MoveOptions = {},
  ): Promise<Job | null> {
    const write = async (client: Prisma.TransactionClient) => {
      const [job] = await client.job.updateManyAndReturn({
        where: { ...options.where, id: jobId, status: { in: from } },
        data,
      });

      return job ?? null;
    };

    if (!FINISHED.has(data.status)) {
      return write(options.client ?? this.prisma);
    }

    // A finish is its own transaction, unless the caller's already is one, so
    // a pipeline's job leaves its place in the same commit as its status.
    const finish = async (tx: Prisma.TransactionClient) => {
      const job = await write(tx);

      return job?.pendingInPipeline && job.pipelineId !== null
        ? this.leavePipeline(tx, job, job.pipelineId)
        : job;
    };

    return options.client
      ? finish(options.client)
      : this.prisma.$transaction(finish, FINISH_TRANSACTION);
  }

  // A job's first finish takes its place off its pipeline's counter, in the
  // transaction of the finish itself (D24): there is no moment at which the job
  // has finished and its pipeline still waits for it. The row is locked from
  // the finish, so no other write clears the flag in between, and the counter
  // is never taken below what its jobs hold.
  private async leavePipeline(
    tx: Prisma.TransactionClient,
    job: Job,
    pipelineId: string,
  ) {
    const left = await tx.job.update({
      where: { id: job.id },
      data: { pendingInPipeline: false },
    });

    const pipeline = await tx.pipeline.update({
      where: { id: pipelineId },
      data: {
        pendingChildren: { decrement: 1 },
        ...(job.status === 'SUCCEEDED'
          ? {}
          : { failedChildren: { increment: 1 } }),
      },
    });

    if (pipeline.pendingChildren === 0) {
      await this.enqueueFinalize(tx, pipeline);
    }

    return left;
  }

  // Written by the transaction that finishes the pipeline's last job, with its
  // outbox row, so the parent is as durable as that job's own status: a crash
  // after the commit leaves a row the relay publishes (A24). The key makes a
  // second one impossible; skipping it rather than failing keeps a job's
  // finish from ever depending on its parent.
  private async enqueueFinalize(
    tx: Prisma.TransactionClient,
    pipeline: Pipeline,
  ) {
    const [finalize] = await tx.job.createManyAndReturn({
      data: [
        {
          userId: pipeline.userId,
          type: 'pipeline.finalize',
          payload: { pipelineId: pipeline.id },
          idempotencyKey: pipelineKey(pipeline.id, 'finalize'),
          correlationId: pipeline.correlationId,
          pipelineId: pipeline.id,
        },
      ],
      skipDuplicates: true,
      select: { id: true, type: true, maxAttempts: true },
    });

    if (finalize) {
      await tx.outbox.create({
        data: outboxEntry(finalize, pipeline.correlationId),
      });
    }
  }

  /**
   * A pipeline and its jobs, as its finalize reads them to sum it up (§6.3e):
   * scoped to the finalize's owner, and without the finalize itself.
   *
   * @returns `null` when the pipeline does not exist or is another account's.
   */
  async pipelineToFinish(userId: string, pipelineId: string) {
    const pipeline = await this.prisma.pipeline.findFirst({
      where: { id: pipelineId, userId },
    });

    if (!pipeline) {
      return null;
    }

    const jobs = await this.prisma.job.findMany({
      where: { pipelineId, type: { not: 'pipeline.finalize' } },
      select: { idempotencyKey: true, type: true, status: true, result: true },
    });

    return { pipeline, jobs };
  }

  /**
   * Writes a running pipeline's final status and summary. Once: a second
   * delivery of its finalize, or a retry after a crash past this write, finds
   * the pipeline finished and leaves it as the first one wrote.
   *
   * @returns the pipeline as written, or `null` when it had already finished.
   */
  async finishPipeline(
    pipelineId: string,
    status: Exclude<PipelineStatus, 'RUNNING'>,
    summary: Prisma.InputJsonObject,
  ) {
    const [finished] = await this.prisma.pipeline.updateManyAndReturn({
      where: { id: pipelineId, status: 'RUNNING' },
      data: { status, summary, finishedAt: new Date() },
    });

    return finished ?? null;
  }

  claim(jobId: string) {
    return this.move(jobId, UNFINISHED_STATUSES, {
      status: 'RUNNING',
      attempts: { increment: 1 },
      lease: { increment: 1 },
      startedAt: new Date(),
    });
  }

  // `lease` is the ownership token: claim() handed this worker that number, and
  // any later claim has moved it on — in this life or a re-driven one, since
  // nothing resets it. A worker whose lease is stale lost the job while it was
  // still running, and must not write over whoever holds it now.
  //
  // RUNNING only. A QUEUED row this lease still matches has been re-driven
  // since, and the re-drive's own delivery will run it: a stale worker
  // finishing it would refuse that delivery its claim.
  succeed(jobId: string, lease: number, result: Prisma.InputJsonValue) {
    return this.move(
      jobId,
      ['RUNNING'],
      {
        status: 'SUCCEEDED',
        result,
        error: Prisma.DbNull,
        finishedAt: new Date(),
      },
      { where: { lease } },
    );
  }

  requeueForRetry(jobId: string, lease: number, error: AttemptFailedError) {
    return this.move(
      jobId,
      ['RUNNING'],
      { status: 'QUEUED', error },
      { where: { lease } },
    );
  }

  deadLetter(jobId: string, lease: number, error: DeadLetterError) {
    return this.move(
      jobId,
      ['RUNNING'],
      { status: 'DEAD_LETTERED', error, finishedAt: new Date() },
      { where: { lease } },
    );
  }

  // The queue abandoned the job outside any attempt we own, so there is no token
  // to match on. `attempts > 0` stands in for it: a re-drive resets the counter
  // to 0, so this cannot overwrite a job an operator has just re-driven. It
  // could overwrite one a worker has also claimed since — which needs a
  // re-drive and a claim to land between the queue failing the job and this
  // write, a window of milliseconds. A job no attempt ever claimed — every
  // delivery failed before the claim, with Postgres unreachable, say — is
  // refused too, and left to the sweep (§7.6).
  abandon(jobId: string, error: DeadLetterError) {
    return this.move(
      jobId,
      UNFINISHED_STATUSES,
      { status: 'DEAD_LETTERED', error, finishedAt: new Date() },
      { where: { attempts: { gt: 0 } } },
    );
  }

  // The sweep found an unfinished row whose queue entry is finished or gone
  // (§7.6). The write is pinned to everything the sweep read, so nothing is
  // finished on stale evidence: the status; the lease, which any claim since
  // has moved on; and the delivery, because a re-drive puts a row back to
  // QUEUED under the same lease, with a newer outbox row of its own.
  abandonStranded(
    jobId: string,
    seen: { status: JobStatus; lease: number; outboxId: bigint },
    error: DeadLetterError,
  ) {
    return this.move(
      jobId,
      [seen.status],
      { status: 'DEAD_LETTERED', error, finishedAt: new Date() },
      {
        where: {
          lease: seen.lease,
          outbox: { none: { id: { gt: seen.outboxId } } },
        },
      },
    );
  }

  // Not a status transition, and deliberately not routed through one: a job's
  // status must not change because it counted. It carries the same ownership
  // token all the same — a worker the queue has given up on must not overwrite
  // the progress of the attempt that replaced it (D25). `RUNNING` only, so a
  // write that arrives after the job finished matches no rows instead of putting
  // a count back onto a terminal row.
  /**
   * @param reclaim drops the monotonic predicate for this one write. The caller
   * sets it when the stored value holds a shape it cannot read, where
   * `progress -> 'processed'` is SQL NULL and the comparison below is therefore
   * neither true nor false but NULL — matching no rows, so the column would
   * stay frozen for the rest of the job's life. There is no Prisma filter for
   * "this jsonb path is SQL NULL", so the decision is made by the only code
   * that has already read the value.
   */
  reportProgress(
    jobId: string,
    lease: number,
    progress: JobProgress,
    { reclaim = false }: { reclaim?: boolean } = {},
  ) {
    const monotonic: Prisma.JobWhereInput = {
      OR: [
        // Nothing reported yet.
        { progress: { equals: Prisma.DbNull } },
        // Monotonic in SQL, not just in the worker's memory: a retry starts a
        // fresh attempt that counts from one again, and without this it would
        // walk the client's bar backwards from where the previous attempt left
        // it (A12). `lte`, so a handler can revise `message` at a count it has
        // already reached.
        { progress: { path: PROCESSED_PATH, lte: progress.processed } },
      ],
    };

    return this.move(
      jobId,
      ['RUNNING'],
      { progress: toStoredProgress(progress) },
      {
        where: {
          lease,
          ...(reclaim ? {} : monotonic),
        },
      },
    );
  }

  /**
   * Records that the job's owner wants it stopped. One statement for both
   * unfinished states, so a job bouncing between them — a retry moves `RUNNING`
   * back to `QUEUED` — cannot slip between two checks and lose the request.
   *
   * Never on `pipeline.finalize`: it is what finishes its pipeline, and its key
   * stops a second one being written (§6.3e). The flag is what every cancel
   * after this one requires, so refusing it here refuses them all.
   *
   * @returns the row as written, or `null` when the job had already finished
   * or is a pipeline's finalize.
   */
  requestCancel(jobId: string) {
    return this.move(
      jobId,
      UNFINISHED_STATUSES,
      { cancelRequested: true },
      { where: { type: { not: 'pipeline.finalize' } } },
    );
  }

  /**
   * Finishes a cancellation nobody is running: `QUEUED` only. A `RUNNING` job is
   * never cancelled from outside, because its handler may be mid-effect and only
   * the worker can see when it has reached a point where stopping is safe. Nor
   * is a job whose effect has committed — waiting for a retry after the charge
   * went through, say — which only its handler may finish, as a success.
   */
  cancelQueued(jobId: string) {
    return this.move(
      jobId,
      ['QUEUED'],
      { status: 'CANCELLED', finishedAt: new Date() },
      { where: { cancelRequested: true, effectCommitted: false } },
    );
  }

  /**
   * Finishes a cancellation at delivery, before any handler runs. Reached by a
   * retry scheduled after the request, or by a redelivery after the worker that
   * was running it died — neither should run the handler again.
   *
   * No lease: this delivery has claimed nothing, and an earlier attempt that
   * did is gone or has lost the job. The flag is the guard, and a re-drive
   * clears it, so this cannot cancel a job an operator has just re-driven. A
   * job whose effect has committed is refused: no handler runs here to see it,
   * and the delivery goes on to claim it, where the handler finds the effect
   * and finishes the job as the success it is.
   */
  cancelBeforeClaim(jobId: string) {
    return this.move(
      jobId,
      UNFINISHED_STATUSES,
      { status: 'CANCELLED', finishedAt: new Date() },
      { where: { cancelRequested: true, effectCommitted: false } },
    );
  }

  /**
   * Adds one reply's usage to the job's totals, and its cost to the server's
   * spend for the UTC day, which `AI_DAILY_BUDGET_USD` is checked against
   * (BILLING_SPEC B6). No lease and no status: what a stale attempt spent was
   * spent, and an increment overwrites nobody's value. Postgres rounds the
   * cost to the millionth of a dollar.
   */
  async addModelUsage(
    jobId: string,
    { tokensIn, tokensOut, estimatedCostUsd }: ModelUsage,
    now = new Date(),
  ) {
    // One transaction: the day's spend and the job's never disagree (B6).
    await this.prisma.$transaction([
      this.prisma.job.updateMany({
        where: { id: jobId },
        data: {
          tokensIn: { increment: tokensIn },
          tokensOut: { increment: tokensOut },
          estimatedCostUsd: { increment: estimatedCostUsd },
        },
      }),
      addToDaySpend(this.prisma, estimatedCostUsd, now),
    ]);
  }

  // The attempt stopped for a reason that is not the job's: the worker is
  // shutting down, or a service the job calls is busy. It is handed back
  // rather than counted against the budget, and the next attempt resumes the
  // job from what it committed.
  release(jobId: string, lease: number) {
    return this.move(
      jobId,
      ['RUNNING'],
      { status: 'QUEUED', attempts: { decrement: 1 } },
      { where: { lease } },
    );
  }

  /**
   * The worker's acknowledgement: the handler saw the request at a boundary and
   * stopped. Requires the flag, so a handler that stops without being asked
   * cannot turn a job into `CANCELLED` that its owner never cancelled.
   */
  cancel(jobId: string, lease: number) {
    return this.move(
      jobId,
      ['RUNNING'],
      { status: 'CANCELLED', finishedAt: new Date() },
      { where: { lease, cancelRequested: true } },
    );
  }

  /**
   * Whether this attempt should keep going: it still owns the job and nobody
   * has asked it to stop. A read of the same predicate its next write will
   * carry, kept here so the predicate has one home.
   */
  async isWanted(jobId: string, lease: number) {
    const job = await this.prisma.job.findFirst({
      where: {
        id: jobId,
        status: 'RUNNING',
        lease,
        cancelRequested: false,
      },
      select: { id: true },
    });

    return job !== null;
  }

  /**
   * Runs `work` and records `checkpoint` in one transaction, so a checkpoint
   * never claims work that did not commit, and work never commits without the
   * checkpoint that lets a later attempt skip it.
   *
   * Guarded by the lease like every other write a worker makes: an attempt that
   * lost the job has its work rolled back with the refused checkpoint.
   *
   * @param checkpoint builds the value from what `work` returned.
   * @returns `{ value }` holding what `work` returned, or `null` when this
   * attempt no longer owns the job and nothing was written.
   */
  commitCheckpoint<T>(
    jobId: string,
    lease: number,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
    checkpoint: (value: T) => Prisma.InputJsonValue,
  ) {
    return this.commitWith(jobId, lease, work, (value) => ({
      checkpoint: checkpoint(value),
    }));
  }

  /**
   * Runs `work` — the job's one irreversible effect — and marks the job
   * `effectCommitted` in one transaction. The mark is a column of the job row
   * rather than "a ledger row exists" because a cancel waiting on the row's
   * lock re-checks only that row: it would not see the new ledger row, and
   * would cancel a job whose effect it was waiting on.
   *
   * Guarded by the lease: an attempt that lost the job — to a redelivery that
   * cancelled it, say — has its effect rolled back.
   *
   * @returns `{ value }` holding what `work` returned, or `null` when this
   * attempt no longer owns the job and nothing was written.
   * @throws whatever `work` throws, the transaction rolled back.
   */
  commitEffect<T>(
    jobId: string,
    lease: number,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return this.commitWith(jobId, lease, work, () => ({
      effectCommitted: true,
    }));
  }

  private async commitWith<T>(
    jobId: string,
    lease: number,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
    mark: (value: T) => Prisma.JobUpdateManyMutationInput,
  ): Promise<{ value: T } | null> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const value = await work(tx);

        // Written after the work, not before: the job row stays locked from
        // here to the commit, and a progress write or a cancel request queued
        // behind that lock should wait for one statement, not the whole batch.
        const saved = await this.move(jobId, ['RUNNING'], mark(value), {
          client: tx,
          where: { lease },
        });

        if (!saved) {
          throw new CheckpointRefused();
        }

        return { value };
      });
    } catch (error) {
      if (error instanceof CheckpointRefused) {
        return null;
      }

      throw error;
    }
  }

  /**
   * Writes a pipeline's batches as jobs, their outbox rows, and the raise of
   * the pipeline's counter, in one transaction (§6.3e). Guarded by the lease
   * like every other write a worker makes.
   *
   * The job is read under a share lock: its terminal transition — the one
   * write that gives its place in the pipeline up — waits for this commit, or
   * this read waits for it. Either way the counter is never raised for a
   * pipeline whose last place has just been given up.
   *
   * Refused once the job's owner has asked it to stop: until this commits the
   * job has written nothing a cancel would leave behind, and a cancel that
   * arrives after it waits for the lock, and finds the batches written.
   *
   * The import numbers its batches under the pipeline, and stamps
   * `fannedOutAt`; an image batch handing its products on numbers them under
   * its own key (K.8). A job that has fanned out once writes nothing more.
   *
   * @returns how many batches were written, and whether the job held its place
   * at all; `null` when this attempt no longer owns the job or has been asked
   * to stop.
   */
  fanOut(jobId: string, lease: number, batches: PipelineBatch[]) {
    return this.prisma.$transaction(
      async (tx) => {
        const [job] = await tx.$queryRaw<FanningOut[]>`
          SELECT "userId", "correlationId", "pipelineId", "pendingInPipeline",
            "idempotencyKey"
          FROM "Job"
          WHERE "id" = ${jobId}::uuid AND "status" = 'RUNNING' AND "lease" = ${lease}
            AND NOT "cancelRequested"
          FOR SHARE`;

        if (!job) {
          return null;
        }

        const {
          userId,
          correlationId,
          pipelineId,
          pendingInPipeline,
          idempotencyKey,
        } = job;

        if (!pendingInPipeline || pipelineId === null) {
          return { holding: false, written: 0 };
        }

        // Every job of a pipeline has a key the server minted: one without is
        // broken data, and a batch it wrote could not be keyed at all.
        if (idempotencyKey === null) {
          throw new Error(`Job ${jobId} of a pipeline has no key`);
        }

        const fromImport = idempotencyKey === pipelineKey(pipelineId, 'import');

        // The import's batches are numbered under the pipeline, any other
        // job's under its own key (K.8).
        const keyOf = (stage: PipelineStage, n: number) =>
          fromImport
            ? pipelineKey(pipelineId, stage, n)
            : handedOnKey(idempotencyKey, stage, n);

        // A job fans out once. A retry after its fan-out committed would plan
        // from the products as they are by then, and could name ones a batch
        // it already wrote is asking about — an import's image batch may have
        // handed them on meanwhile — and the model would be paid twice.
        if (
          await this.hasFannedOut(tx, userId, pipelineId, fromImport, keyOf)
        ) {
          return { holding: true, written: 0 };
        }

        const numbered = new Map<string, number>();
        const rows = batches.map(({ stage, type, payload }) => {
          const n = numbered.get(stage) ?? 0;

          numbered.set(stage, n + 1);

          return {
            userId,
            correlationId,
            pipelineId,
            pendingInPipeline: true,
            idempotencyKey: keyOf(stage, n),
            type,
            payload,
          };
        });

        let written = 0;

        for (const chunk of chunked(rows, INSERT_CHUNK)) {
          // A batch an earlier attempt wrote is skipped, not returned, so only
          // the new ones get an outbox row and a place in the counter.
          const created = await tx.job.createManyAndReturn({
            data: chunk,
            skipDuplicates: true,
            select: { id: true, type: true, maxAttempts: true },
          });

          if (created.length > 0) {
            await tx.outbox.createMany({
              data: created.map((child) => outboxEntry(child, correlationId)),
            });
          }

          written += created.length;
        }

        if (written > 0) {
          await tx.pipeline.update({
            where: { id: pipelineId },
            data: { pendingChildren: { increment: written } },
          });
        }

        // Even when nothing needed a batch: every one the import plans exists.
        // Stamped once, by the fan-out that wrote them; a retry's finds it set.
        if (fromImport) {
          await tx.pipeline.updateMany({
            where: { id: pipelineId, fannedOutAt: null },
            data: { fannedOutAt: new Date() },
          });
        }

        return { holding: true, written };
      },
      { timeout: FAN_OUT_TIMEOUT_MS },
    );
  }

  // The import by the stamp its fan-out leaves, even one that needed no batch;
  // any other job by the first batch of a stage it hands on.
  private async hasFannedOut(
    tx: Prisma.TransactionClient,
    userId: string,
    pipelineId: string,
    fromImport: boolean,
    keyOf: (stage: PipelineStage, n: number) => string,
  ) {
    if (fromImport) {
      const { fannedOutAt } = await tx.pipeline.findUniqueOrThrow({
        where: { id: pipelineId },
        select: { fannedOutAt: true },
      });

      return fannedOutAt !== null;
    }

    const written = await tx.job.findFirst({
      where: {
        userId,
        idempotencyKey: { in: [keyOf('enrich', 0), keyOf('images', 0)] },
      },
      select: { id: true },
    });

    return written !== null;
  }

  /**
   * @param fromStart also clears the checkpoint, so the job does its work again
   * from the beginning instead of resuming (D26).
   */
  redrive(
    jobId: string,
    client?: Prisma.TransactionClient,
    { fromStart = false }: { fromStart?: boolean } = {},
  ) {
    return this.move(
      jobId,
      ['DEAD_LETTERED'],
      fromStart
        ? { ...REDRIVE_RESET, checkpoint: Prisma.DbNull }
        : REDRIVE_RESET,
      { client },
    );
  }

  /**
   * The set form of {@link redrive}, for a bulk re-drive. Takes a transaction
   * rather than offering one, because the caller must write each job's outbox
   * row in the same commit.
   *
   * The status predicate is checked again here rather than trusted from the
   * caller's SELECT: a job someone else re-drove in between is skipped, not
   * re-driven twice — so two overlapping bulk calls cannot enqueue one job
   * twice.
   */
  redriveMany(jobIds: string[], client: Prisma.TransactionClient) {
    return client.job.updateManyAndReturn({
      where: { id: { in: jobIds }, status: 'DEAD_LETTERED' },
      data: REDRIVE_RESET,
    });
  }
}
