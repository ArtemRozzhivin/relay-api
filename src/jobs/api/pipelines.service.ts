import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { Pipeline } from '../../generated/prisma/client.js';
import type { JobStatus } from '../../generated/prisma/enums.js';
import {
  IdempotencyKeyReusedError,
  PipelineNotFoundError,
  TooManyRunningPipelinesError,
  UploadNotFoundError,
} from '../../common/errors/app-error.js';
import { StorageService } from '../../storage/storage.service.js';
import { uploadPrefix } from '../../storage/object-keys.js';
import { lockAccount } from '../../prisma/account-lock.js';
import { outboxEntry } from '../delivery/job-queue.js';
import { pipelineKey } from '../engine/pipeline-keys.js';
import type { ListPipelinesQuery, StartPipelineInput } from '../jobs.schema.js';
import { JobsService } from './jobs.service.js';
import { requestHash } from './request-hash.js';
import { assertUnderCap } from './unfinished-caps.js';
import { isUniqueViolation } from '../../prisma/unique-violation.js';
import { toPage } from '../../common/pagination/cursor.js';

interface StartArgs {
  userId: string;
  idempotencyKey: string;
  correlationId: string;
  input: StartPipelineInput;
}

@Injectable()
export class PipelinesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly jobs: JobsService,
  ) {}

  /**
   * Starts a pipeline once per `(userId, idempotencyKey)`: the pipeline, its
   * import and the import's outbox row commit together, then the import is
   * enqueued directly, as a submitted job is (§6.3e).
   *
   * @returns the pipeline as a client sees it, and whether it is a replay.
   * @throws IdempotencyKeyReusedError (422) when the key was first used with a
   * different body.
   * @throws UploadNotFoundError (422) when the key names no upload of the
   * caller's that still exists.
   * @throws TooManyUnfinishedJobsError (429) when the caller already has as many
   * unfinished imports as it may (D32). A replay is answered as one all the
   * same.
   * @throws TooManyRunningPipelinesError (429) when another of the caller's
   * pipelines is still running.
   */
  async start({ userId, idempotencyKey, correlationId, input }: StartArgs) {
    await this.checkUpload(userId, idempotencyKey, input.key);

    const hash = requestHash(input);
    let committed;

    try {
      committed = await this.prisma.$transaction(async (tx) => {
        await lockAccount(tx, userId);

        // First, so a replay fails here on the unique key and is answered as
        // one even with the account at its import cap.
        const pipeline = await tx.pipeline.create({
          data: { userId, idempotencyKey, requestHash: hash, correlationId },
        });

        const job = await tx.job.create({
          data: {
            userId,
            idempotencyKey: pipelineKey(pipeline.id, 'import'),
            correlationId,
            type: 'import.csv',
            payload: { key: input.key },
            pipelineId: pipeline.id,
            // The place the pipeline's counter starts with.
            pendingInPipeline: true,
          },
        });

        await assertUnderCap(tx, userId, job.type);

        // One at a time (D32): its batches count against no cap, so the
        // pipeline as a whole is what is limited. Counted after the write, as
        // the caps are, so the count includes this one.
        const running = await tx.pipeline.count({
          where: { userId, status: 'RUNNING' },
        });

        if (running > 1) {
          throw new TooManyRunningPipelinesError();
        }

        const outbox = await tx.outbox.create({
          data: outboxEntry(job, correlationId),
        });

        return { pipeline, job, outboxId: outbox.id };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const existing = await this.prisma.pipeline.findUniqueOrThrow({
          where: { userId_idempotencyKey: { userId, idempotencyKey } },
        });

        // As for a submit: the unique index decided which request was first,
        // and this only says whether the loser was a retry of it (D28).
        if (existing.requestHash !== hash) {
          throw new IdempotencyKeyReusedError();
        }

        return { pipeline: await this.describeOne(existing), replayed: true };
      }

      throw error;
    }

    const { pipeline, job, outboxId } = committed;

    // Read before the enqueue, so the answer is what this request committed,
    // as a submit's is, whatever a worker does with the import meanwhile.
    const started = await this.describeOne(pipeline);

    await this.jobs.publishNow(job, outboxId, correlationId);

    return { pipeline: started, replayed: false };
  }

  /**
   * @throws PipelineNotFoundError (404) when the pipeline does not exist or is
   * another tenant's.
   */
  async findOne(userId: string, id: string) {
    const pipeline = await this.prisma.pipeline.findFirst({
      where: { id, userId },
    });

    if (!pipeline) {
      throw new PipelineNotFoundError();
    }

    return this.describeOne(pipeline);
  }

  /**
   * The account's pipelines, newest first, one page per call, each as
   * {@link findOne} answers it. Paged as `GET /jobs` is (D14): a cursor of
   * the last item's (createdAt, id), and no total.
   */
  async findMany(
    userId: string,
    { status, limit, cursor }: ListPipelinesQuery,
  ) {
    const rows = await this.prisma.pipeline.findMany({
      where: {
        userId,
        ...(status ? { status } : {}),
        // Strictly after the cursor in (createdAt, id) order; the id breaks
        // ties, which a millisecond clock makes common.
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const page = toPage(rows, limit, (pipeline) => ({
      createdAt: pipeline.createdAt.toISOString(),
      id: pipeline.id,
    }));

    return { ...page, items: await this.describe(userId, page.items) };
  }

  // As submit() checks an import's upload, and lets a replay through once the
  // file has expired; the replay is looked for among pipelines, not jobs.
  private async checkUpload(
    userId: string,
    idempotencyKey: string,
    key: string,
  ) {
    if (
      key.startsWith(uploadPrefix(userId)) &&
      (await this.storage.exists(key))
    ) {
      return;
    }

    const accepted = await this.prisma.pipeline.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey } },
      select: { id: true },
    });

    if (!accepted) {
      throw new UploadNotFoundError();
    }
  }

  // What a client sees: how many of the pipeline's jobs of each type are in
  // each status, which is how it follows a run and finds a failed batch. The
  // fingerprint and the counters are not part of it: the counters count first
  // outcomes, which a re-drive leaves behind, and would read as a contradiction
  // of the statuses beside them. Nor is the fan-out's moment, which the status
  // already says all a client needs of.
  private async describeOne(pipeline: Pipeline) {
    const [described] = await this.describe(pipeline.userId, [pipeline]);

    return described!;
  }

  // Two queries for any number of pipelines, not two each: a page of a
  // hundred would otherwise be two hundred round trips.
  private async describe(userId: string, pipelines: Pipeline[]) {
    if (pipelines.length === 0) {
      return [];
    }

    const ids = pipelines.map(({ id }) => id);
    const [importJobs, counted] = await Promise.all([
      this.prisma.job.findMany({
        where: {
          userId,
          idempotencyKey: { in: ids.map((id) => pipelineKey(id, 'import')) },
        },
        select: { id: true, idempotencyKey: true },
      }),
      this.prisma.job.groupBy({
        by: ['pipelineId', 'type', 'status'],
        where: { pipelineId: { in: ids } },
        _count: { _all: true },
      }),
    ]);

    const importJobIds = new Map(
      importJobs.map(({ id, idempotencyKey }) => [idempotencyKey, id]),
    );
    const jobs = new Map<
      string,
      Record<string, Partial<Record<JobStatus, number>>>
    >();

    for (const { pipelineId, type, status, _count } of counted) {
      const byType = jobs.get(pipelineId!) ?? {};

      byType[type] = { ...byType[type], [status]: _count._all };
      jobs.set(pipelineId!, byType);
    }

    return pipelines.map(
      ({
        requestHash: _requestHash,
        pendingChildren: _pendingChildren,
        failedChildren: _failedChildren,
        fannedOutAt: _fannedOutAt,
        ...pipeline
      }) => {
        const importJobId = importJobIds.get(
          pipelineKey(pipeline.id, 'import'),
        );

        // Written in the transaction that wrote the pipeline, so missing
        // means the data is broken, not that the pipeline is young.
        if (importJobId === undefined) {
          throw new Error(`Pipeline ${pipeline.id} has no import job`);
        }

        return { ...pipeline, importJobId, jobs: jobs.get(pipeline.id) ?? {} };
      },
    );
  }
}
