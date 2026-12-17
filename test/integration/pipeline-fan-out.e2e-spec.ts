import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestingModule } from '@nestjs/testing';
import { PrismaModule } from '../../src/prisma/prisma.module.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { JobTransitionService } from '../../src/jobs/engine/job-transition.service.js';
import type { PipelineBatch } from '../../src/jobs/engine/job-context.js';
import {
  handedOnKey,
  pipelineKey,
} from '../../src/jobs/engine/pipeline-keys.js';
import type { JobStatus } from '../../src/generated/prisma/enums.js';
import {
  createTestModule,
  createThrowawayUser,
  deleteUsers,
  seedJob,
  seedPipeline,
} from '../support/db.js';

const enrich = (...skus: string[]): PipelineBatch => ({
  stage: 'enrich',
  type: 'ai.enrich',
  payload: { skus },
});

const images = (...skus: string[]): PipelineBatch => ({
  stage: 'images',
  type: 'image.process',
  payload: { skus },
});

// The one transaction that writes a pipeline's batches (§6.3e): each a job
// under a key the server mints, with its outbox row, and the counter raised by
// as many — and nothing twice, whoever runs it again.
describe("a pipeline's fan-out", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let transitions: JobTransitionService;
  const users: string[] = [];

  // A pipeline whose import is running on attempt 1, under lease 1.
  const importing = async (
    job: {
      status?: JobStatus;
      pendingInPipeline?: boolean;
      cancelRequested?: boolean;
    } = {},
  ) => {
    const userId = await createThrowawayUser(prisma, 'fan-out');

    users.push(userId);

    const pipeline = await seedPipeline(prisma, { userId });
    const importJob = await seedJob(prisma, {
      userId,
      type: 'import.csv',
      idempotencyKey: pipelineKey(pipeline.id, 'import'),
      correlationId: 'the-request',
      pipelineId: pipeline.id,
      pendingInPipeline: true,
      status: 'RUNNING',
      attempts: 1,
      ...job,
    });

    return { userId, pipelineId: pipeline.id, importJobId: importJob.id };
  };

  const batchesOf = (pipelineId: string) =>
    prisma.job.findMany({
      where: { pipelineId, type: { not: 'import.csv' } },
      include: { outbox: true },
      orderBy: { idempotencyKey: 'asc' },
    });

  const pendingOf = async (pipelineId: string) =>
    (await prisma.pipeline.findUniqueOrThrow({ where: { id: pipelineId } }))
      .pendingChildren;

  const fannedOutAt = async (pipelineId: string) =>
    (await prisma.pipeline.findUniqueOrThrow({ where: { id: pipelineId } }))
      .fannedOutAt;

  beforeAll(async () => {
    moduleRef = await createTestModule({
      imports: [PrismaModule],
      providers: [JobTransitionService],
    });
    prisma = moduleRef.get(PrismaService);
    transitions = moduleRef.get(JobTransitionService);
  });

  afterAll(async () => {
    await deleteUsers(prisma, users);
    await moduleRef?.close();
  });

  it('writes each batch as a job of the pipeline, with its outbox row, and raises the counter', async () => {
    const { userId, pipelineId, importJobId } = await importing();

    await expect(
      transitions.fanOut(importJobId, 1, [
        enrich('A', 'B'),
        images('A'),
        enrich('C'),
      ]),
    ).resolves.toEqual({ holding: true, written: 3 });

    const batches = await batchesOf(pipelineId);

    expect(
      batches.map((job) => ({
        key: job.idempotencyKey,
        type: job.type,
        payload: job.payload,
        status: job.status,
        userId: job.userId,
        correlationId: job.correlationId,
        pendingInPipeline: job.pendingInPipeline,
        queues: job.outbox.map(({ queue }) => queue),
      })),
    ).toEqual([
      {
        key: pipelineKey(pipelineId, 'enrich', 0),
        type: 'ai.enrich',
        payload: { skus: ['A', 'B'] },
        status: 'QUEUED',
        userId,
        correlationId: 'the-request',
        pendingInPipeline: true,
        queues: ['relay-ai'],
      },
      {
        key: pipelineKey(pipelineId, 'enrich', 1),
        type: 'ai.enrich',
        payload: { skus: ['C'] },
        status: 'QUEUED',
        userId,
        correlationId: 'the-request',
        pendingInPipeline: true,
        queues: ['relay-ai'],
      },
      {
        key: pipelineKey(pipelineId, 'images', 0),
        type: 'image.process',
        payload: { skus: ['A'] },
        status: 'QUEUED',
        userId,
        correlationId: 'the-request',
        pendingInPipeline: true,
        queues: ['relay-jobs'],
      },
    ]);
    // The import's own place, and one for each batch.
    expect(await pendingOf(pipelineId)).toBe(4);
  });

  it('writes nothing twice when it runs again', async () => {
    const { pipelineId, importJobId } = await importing();
    const all = [enrich('A'), enrich('B'), images('A')];

    await transitions.fanOut(importJobId, 1, all);

    await expect(transitions.fanOut(importJobId, 1, all)).resolves.toEqual({
      holding: true,
      written: 0,
    });

    const batches = await batchesOf(pipelineId);

    expect(batches).toHaveLength(3);
    expect(batches.flatMap(({ outbox }) => outbox)).toHaveLength(3);
    expect(await pendingOf(pipelineId)).toBe(4);
  });

  // A retry plans from the products as they are by then: since K.8 it may
  // name products an image batch has meanwhile made ready and handed on, which
  // a second batch would pay the model for again.
  it.each([
    ['batches the first did not', [enrich('A')]],
    ['a batch, after a first that needed none', []],
  ])(
    'writes nothing once it has fanned out, not even %s',
    async (_what, first) => {
      const { pipelineId, importJobId } = await importing();

      await transitions.fanOut(importJobId, 1, first);

      await expect(
        transitions.fanOut(importJobId, 1, [enrich('A'), enrich('B')]),
      ).resolves.toEqual({ holding: true, written: 0 });
      expect(await batchesOf(pipelineId)).toHaveLength(first.length);
      expect(await pendingOf(pipelineId)).toBe(1 + first.length);
    },
  );

  it.each([
    ['a lease another attempt has moved on from', 0, {}],
    ['a job that has finished', 1, { status: 'SUCCEEDED' as const }],
  ])('writes nothing for %s', async (_what, lease, job) => {
    const { pipelineId, importJobId } = await importing(job);

    await expect(
      transitions.fanOut(importJobId, lease, [enrich('A')]),
    ).resolves.toBeNull();
    expect(await batchesOf(pipelineId)).toEqual([]);
    expect(await pendingOf(pipelineId)).toBe(1);
  });

  it('writes nothing for a job that holds no place in its pipeline', async () => {
    const { pipelineId, importJobId } = await importing({
      pendingInPipeline: false,
    });

    await expect(
      transitions.fanOut(importJobId, 1, [enrich('A')]),
    ).resolves.toEqual({ holding: false, written: 0 });
    expect(await batchesOf(pipelineId)).toEqual([]);
    expect(await pendingOf(pipelineId)).toBe(1);
    expect(await fannedOutAt(pipelineId)).toBeNull();
  });

  // How the pipeline ends turns on it (§6.3e): written means not FAILED.
  it('marks the pipeline fanned out once, even when no product needed a batch', async () => {
    const { pipelineId, importJobId } = await importing();

    await transitions.fanOut(importJobId, 1, []);

    const first = await fannedOutAt(pipelineId);

    expect(first).toBeInstanceOf(Date);

    await transitions.fanOut(importJobId, 1, [enrich('A')]);

    expect(await fannedOutAt(pipelineId)).toEqual(first);
  });

  // An image batch hands its products on to be enriched (K.8), under its own
  // key: two image batches would otherwise both write `enrich:0`, and the
  // second's products would never be enriched.
  describe('from an image batch', () => {
    // A pipeline whose import wrote two image batches, each now running on
    // attempt 1, under lease 1.
    const imaging = async (job: { pendingInPipeline?: boolean } = {}) => {
      const { pipelineId, importJobId } = await importing();

      await transitions.fanOut(importJobId, 1, [images('A'), images('B')]);

      const batches = await prisma.job.findMany({
        where: { pipelineId, type: 'image.process' },
        orderBy: { idempotencyKey: 'asc' },
      });

      await prisma.job.updateMany({
        where: { id: { in: batches.map(({ id }) => id) } },
        data: { status: 'RUNNING', attempts: 1, lease: 1, ...job },
      });

      return { pipelineId, batches };
    };

    const handedOnOf = async (pipelineId: string) =>
      (await batchesOf(pipelineId)).filter(({ type }) => type === 'ai.enrich');

    it('writes its batches under its own key, and raises the counter while it holds its place', async () => {
      const { pipelineId, batches } = await imaging();
      const [first, second] = batches;
      const stamped = await fannedOutAt(pipelineId);

      await expect(
        transitions.fanOut(first!.id, 1, [enrich('A')]),
      ).resolves.toEqual({ holding: true, written: 1 });
      await expect(
        transitions.fanOut(second!.id, 1, [enrich('B')]),
      ).resolves.toEqual({ holding: true, written: 1 });
      // A retry of the first writes nothing, not even a batch it did not.
      await expect(
        transitions.fanOut(first!.id, 1, [enrich('A'), enrich('C')]),
      ).resolves.toEqual({ holding: true, written: 0 });

      expect(
        (await handedOnOf(pipelineId)).map((job) => ({
          key: job.idempotencyKey,
          payload: job.payload,
          pendingInPipeline: job.pendingInPipeline,
          outbox: job.outbox.length,
        })),
      ).toEqual([
        {
          key: handedOnKey(pipelineKey(pipelineId, 'images', 0), 'enrich', 0),
          payload: { skus: ['A'] },
          pendingInPipeline: true,
          outbox: 1,
        },
        {
          key: handedOnKey(pipelineKey(pipelineId, 'images', 1), 'enrich', 0),
          payload: { skus: ['B'] },
          pendingInPipeline: true,
          outbox: 1,
        },
      ]);
      // The import's place, the two image batches' and the two handed on.
      expect(await pendingOf(pipelineId)).toBe(5);
      // The import's to stamp: an image batch's fan-out leaves it as it was.
      expect(await fannedOutAt(pipelineId)).toEqual(stamped);
    });

    // Re-driven after it finished, the pipeline may have finished too: its
    // batches would run outside every count.
    it('writes nothing once it has given its place up', async () => {
      const { pipelineId, batches } = await imaging({
        pendingInPipeline: false,
      });

      await expect(
        transitions.fanOut(batches[0]!.id, 1, [enrich('A')]),
      ).resolves.toEqual({ holding: false, written: 0 });
      expect(await handedOnOf(pipelineId)).toEqual([]);
      expect(await pendingOf(pipelineId)).toBe(3);
    });
  });

  // The last point at which a cancel leaves nothing behind: past it, a whole
  // pipeline of batches would run for an import its owner stopped.
  it('writes nothing once its owner has asked the import to stop', async () => {
    const { pipelineId, importJobId } = await importing({
      cancelRequested: true,
    });

    await expect(
      transitions.fanOut(importJobId, 1, [enrich('A'), images('A')]),
    ).resolves.toBeNull();
    expect(await batchesOf(pipelineId)).toEqual([]);
    expect(await pendingOf(pipelineId)).toBe(1);
    expect(await fannedOutAt(pipelineId)).toBeNull();
  });
});
