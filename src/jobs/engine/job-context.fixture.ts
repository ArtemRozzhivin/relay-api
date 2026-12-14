import type { Prisma } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { JobContext, ModelUsage, PipelineBatch } from './job-context.js';
import type { JobProgress } from './job-progress.js';

/**
 * A `JobContext` that records what a handler reported instead of writing it.
 * Lives beside the code rather than in `test/` because the unit tier imports it
 * from `src/`.
 */
export const recordingContext = ({
  stopAfterChecks = Infinity,
  jobId = 'a-job',
  userId = 'a-user',
  attempt = 1,
  lastAttempt = false,
  checkpoint = null,
  pipelineId = null,
  client,
}: {
  /** How many `shouldStop()` calls answer false before one answers true. */
  stopAfterChecks?: number;

  /**
   * A real job's id when the handler writes a row that refers to its job, as
   * a `SideEffect` does.
   */
  jobId?: string;
  userId?: string;
  attempt?: number;
  lastAttempt?: boolean;

  /** What the context reports an earlier attempt committed. */
  checkpoint?: Prisma.JsonValue | null;

  /** The pipeline the job belongs to; `fanOut()` records what it is handed. */
  pipelineId?: string | null;

  /**
   * The database `commit()` writes through, and the job's model usage is
   * added to. Without one `commit()` throws, which is right for a handler
   * that has no batch to commit.
   */
  client?: PrismaService;
} = {}) => {
  const reports: JobProgress[] = [];
  const lines: string[] = [];
  const checkpoints: Prisma.InputJsonValue[] = [];
  const usages: ModelUsage[] = [];
  const fannedOut: PipelineBatch[][] = [];
  let checks = 0;

  const context: JobContext = {
    jobId,
    userId,
    attempt,
    lastAttempt,
    checkpoint,
    pipelineId,
    reportProgress: async (progress) => {
      reports.push(progress);
    },
    shouldStop: async () => {
      checks += 1;

      return checks > stopAfterChecks;
    },
    commit: async (work, checkpointOf) => {
      if (!client) {
        throw new Error('This context has no database to commit through');
      }

      const value = await client.$transaction((tx) => work(tx));

      checkpoints.push(checkpointOf(value));

      return value;
    },
    commitEffect: async (work) => {
      if (!client) {
        throw new Error('This context has no database to commit through');
      }

      return client.$transaction((tx) => work(tx));
    },
    recordModelUsage: async (usage) => {
      usages.push(usage);

      // On the job's row too, as the real context writes it, so what reads a
      // job's usage sees it. Not the day's spend: a test of the budget sets
      // that itself.
      if (client) {
        await client.job.updateMany({
          where: { id: jobId },
          data: {
            tokensIn: { increment: usage.tokensIn },
            tokensOut: { increment: usage.tokensOut },
            estimatedCostUsd: { increment: usage.estimatedCostUsd },
          },
        });
      }
    },
    fanOut: async (batches) => {
      if (pipelineId === null) {
        throw new Error('This context belongs to no pipeline');
      }

      fannedOut.push(batches);

      return batches.length;
    },
    log: (message) => {
      lines.push(message);
    },
  };

  return {
    context,
    reports,
    lines,
    checkpoints,
    usages,
    fannedOut,
    checks: () => checks,
  };
};
