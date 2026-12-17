import 'dotenv/config';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { TestingModule } from '@nestjs/testing';
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { PrismaModule } from '../../src/prisma/prisma.module.js';
import { StorageModule } from '../../src/storage/storage.module.js';
import { RedisModule } from '../../src/redis/redis.module.js';
import {
  PHOTO_REFUSALS_PER_DAY,
  PhotoRefusalsService,
} from '../../src/enrichment/photo-refusals.service.js';
import { StorageService } from '../../src/storage/storage.service.js';
import { productImageKey } from '../../src/storage/object-keys.js';
import { hashEnrichmentInput } from '../../src/enrichment/enrichment-input.js';
import { deleteProductImages } from '../support/product-images.js';
import { anEnrichment } from '../support/enrichment.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { ProductsModule } from '../../src/products/products.module.js';
import { ProductsService } from '../../src/products/products.service.js';
import { EnrichmentModule } from '../../src/enrichment/enrichment.module.js';
import {
  LLM_PROVIDER,
  LlmRateLimitError,
  LlmTimeoutError,
  estimateCostUsd,
  type LlmProvider,
  type LlmReply,
  type LlmRequest,
} from '../../src/enrichment/llm-provider.js';
import { CATEGORIES } from '../../src/enrichment/taxonomy.js';
import { REPLY_FIELDS } from '../../src/enrichment/enrichment-reply.js';
import { AiEnrichJobHandler } from '../../src/jobs/handlers/ai-enrich/ai-enrich.handler.js';
import { JobRateLimitedError } from '../../src/jobs/engine/job-handler.js';
import { recordingContext } from '../../src/jobs/engine/job-context.fixture.js';
import {
  createTestModule,
  createThrowawayUser,
  deleteUsers,
  putOnPlan,
  seedJob,
} from '../support/db.js';
import { BillingModule } from '../../src/billing/billing.module.js';
import { RetryableJobError } from '../../src/common/errors/app-error.js';
import {
  AI_PRODUCTS,
  AiAllowanceService,
} from '../../src/billing/ai-allowance.service.js';
import { monthOf } from '../../src/billing/periods.js';

// The handler against Postgres, with the fake model the worker is given: what
// it asks, what it records, and what the database refuses whatever it is told.
describe('the ai.enrich handler', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let products: ProductsService;
  let llm: LlmProvider;
  let handler: AiEnrichJobHandler;
  let allowance: AiAllowanceService;
  let storage: StorageService;
  let refusals: PhotoRefusalsService;
  const s3 = new S3Client({ region: process.env.AWS_REGION });
  const bucket = process.env.S3_BUCKET!;
  const users: string[] = [];
  // Each store's job, for the rows that refer to it: the allowance's
  // SideEffect. Runs on one store are attempts of one job unless a test makes
  // another.
  const jobs = new Map<string, string>();

  const newJob = async (userId: string) =>
    (await seedJob(prisma, { userId, type: 'ai.enrich', payload: {} })).id;

  const store = async (
    ...names: [sku: string, name: string, description?: string][]
  ) => {
    const userId = await createThrowawayUser(prisma, 'enrich');

    users.push(userId);
    jobs.set(userId, await newJob(userId));
    await prisma.product.createMany({
      data: names.map(([sku, name, description = null]) => ({
        userId,
        sku,
        name,
        description,
        priceCents: 100,
        currency: 'EUR',
      })),
    });

    return userId;
  };

  const contextOf = (
    userId: string,
    options: Parameters<typeof recordingContext>[0] = {},
  ) =>
    recordingContext({
      jobId: jobs.get(userId),
      userId,
      client: prisma,
      ...options,
    });

  const run = (userId: string, skus: string[]) =>
    handler.run(contextOf(userId).context, { skus });

  const stored = async (userId: string) =>
    Object.fromEntries(
      (
        await prisma.product.findMany({
          where: { userId },
          orderBy: { sku: 'asc' },
        })
      ).map((product) => [
        product.sku,
        {
          status: product.enrichmentStatus,
          category: product.category,
          tags: product.tags,
          error: product.enrichmentError,
        },
      ]),
    );

  // PK's columns, as stored.
  const SHOWN_APART: readonly string[] = [
    'sku',
    'category',
    'tags',
    'generatedDescription',
  ];

  const written = async (userId: string) =>
    Object.fromEntries(
      (
        await prisma.product.findMany({
          where: { userId },
          orderBy: { sku: 'asc' },
        })
      ).map((product) => [
        product.sku,
        {
          description: product.description,
          generatedDescription: product.generatedDescription,
          // Every other field of an answer, however many there come to be.
          others: REPLY_FIELDS.filter(
            (field) => !SHOWN_APART.includes(field),
          ).map((field) => product[field as keyof typeof product]),
        },
      ]),
    );

  const view = async (userId: string) =>
    Object.fromEntries(
      (await products.findMany(userId, { limit: 20 })).items.map((product) => [
        product.sku,
        product.enrichment,
      ]),
    );

  beforeAll(async () => {
    // These cases make the fake fail through product names.
    vi.stubEnv('FAKE_LLM_DIRECTIVES', 'true');
    moduleRef = await createTestModule({
      imports: [
        PrismaModule,
        RedisModule,
        StorageModule,
        ProductsModule,
        EnrichmentModule,
        BillingModule,
      ],
      providers: [AiEnrichJobHandler, PhotoRefusalsService],
    });
    prisma = moduleRef.get(PrismaService);
    products = moduleRef.get(ProductsService);
    llm = moduleRef.get(LLM_PROVIDER);
    handler = moduleRef.get(AiEnrichJobHandler);
    allowance = moduleRef.get(AiAllowanceService);
    storage = moduleRef.get(StorageService);
    refusals = moduleRef.get(PhotoRefusalsService);
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await Promise.all(
      users.map((userId) => deleteProductImages(s3, bucket, userId)),
    );
    await deleteUsers(prisma, users);
    await moduleRef?.close();
    vi.unstubAllEnvs();
  });

  it('records a listed category and tags for each product, in one request', async () => {
    const userId = await store(
      ['MUG', 'Stoneware Mug'],
      ['SHIRT', 'Blue Cotton Shirt'],
    );
    const enrich = vi.spyOn(llm, 'enrich');

    expect(await run(userId, ['MUG', 'SHIRT', 'GONE'])).toEqual({
      requested: 3,
      enriched: 2,
      failed: 0,
      superseded: 0,
      alreadyReady: 0,
      notFound: ['GONE'],
    });
    expect(enrich).toHaveBeenCalledOnce();
    expect(await view(userId)).toEqual({
      MUG: expect.objectContaining({
        status: 'READY',
        category: expect.toBeOneOf(CATEGORIES),
        tags: ['stoneware', 'mug'],
      }),
      SHIRT: expect.objectContaining({
        status: 'READY',
        category: expect.toBeOneOf(CATEGORIES),
        tags: ['blue', 'cotton', 'shirt'],
      }),
    });
  });

  it('records every field, and a description only for a product without one, leaving its own alone', async () => {
    const userId = await store(
      ['SHIRT', "Acme men's black cotton shirt XL"],
      ['OWN', 'Acme oak desk', 'Made in our workshop.'],
    );

    await run(userId, ['SHIRT', 'OWN']);

    expect(await view(userId)).toEqual({
      SHIRT: {
        status: 'READY',
        category: expect.toBeOneOf(CATEGORIES),
        tags: expect.any(Array),
        attributes: {
          brand: 'acme',
          color: 'black',
          material: 'cotton',
          size: 'XL',
          gender: 'male',
          ageGroup: null,
        },
        seo: {
          title: expect.stringMatching(/^acme men's black cotton shirt xl \| /),
          description: expect.stringMatching(/^Buy acme men's/),
        },
        generatedDescription: expect.stringContaining('black cotton shirt'),
      },
      OWN: expect.objectContaining({
        status: 'READY',
        attributes: expect.objectContaining({ material: 'oak' }),
        generatedDescription: null,
      }),
    });
    expect(await written(userId)).toMatchObject({
      SHIRT: { description: null },
      OWN: { description: 'Made in our workshop.' },
    });
  });

  it('drops the generated description once the product has a description of its own', async () => {
    const userId = await store(['SHIRT', 'Acme black shirt']);

    await run(userId, ['SHIRT']);
    expect((await written(userId)).SHIRT.generatedDescription).not.toBeNull();

    // What a re-import that now gives it a description writes.
    await prisma.product.updateMany({
      where: { userId },
      data: { description: 'Our own words.' },
    });
    expect((await view(userId)).SHIRT).toEqual({ status: 'PENDING' });

    await run(userId, ['SHIRT']);

    expect((await stored(userId)).SHIRT).toMatchObject({ status: 'READY' });
    expect((await written(userId)).SHIRT).toMatchObject({
      description: 'Our own words.',
      generatedDescription: null,
    });
  });

  // A19's core: the bad answer costs its own product, and is never written.
  it('fails only the product given a category outside the list, with the reason', async () => {
    const userId = await store(
      ['LAMP', 'Odd Lamp [llm:off-taxonomy]'],
      ['MUG', 'Stoneware Mug'],
    );
    const enrich = vi.spyOn(llm, 'enrich');

    expect(await run(userId, ['LAMP', 'MUG'])).toMatchObject({
      enriched: 1,
      failed: 1,
    });

    // One corrective request, about the refused product alone.
    expect(enrich).toHaveBeenCalledTimes(2);
    expect(enrich.mock.calls[1][0]).toEqual({
      products: [
        { sku: 'LAMP', name: 'Odd Lamp [llm:off-taxonomy]', description: null },
      ],
      correction: 'LAMP: category: "gadgets" is not one of the categories',
    });
    expect(await stored(userId)).toEqual({
      LAMP: {
        status: 'FAILED',
        category: null,
        tags: [],
        error: 'category: "gadgets" is not one of the categories',
      },
      MUG: {
        status: 'READY',
        category: expect.toBeOneOf(CATEGORIES),
        tags: ['stoneware', 'mug'],
        error: null,
      },
    });
  });

  it('fails every product of a reply that is still not JSON after the corrective request', async () => {
    const userId = await store(
      ['LAMP', 'Lamp [llm:malformed]'],
      ['MUG', 'Stoneware Mug'],
    );
    const enrich = vi.spyOn(llm, 'enrich');

    expect(await run(userId, ['LAMP', 'MUG'])).toMatchObject({
      enriched: 0,
      failed: 2,
    });
    expect(enrich).toHaveBeenCalledTimes(2);
    expect(await view(userId)).toEqual({
      LAMP: { status: 'FAILED', error: 'The reply was not JSON' },
      MUG: { status: 'FAILED', error: 'The reply was not JSON' },
    });
  });

  it('records what the corrective request answered', async () => {
    const userId = await store(['LAMP', 'Lamp [llm:malformed-once]']);

    expect(await run(userId, ['LAMP'])).toMatchObject({
      enriched: 1,
      failed: 0,
    });
    expect((await view(userId)).LAMP).toMatchObject({ status: 'READY' });
  });

  it('leaves a product whose name changed while the model answered to the next run', async () => {
    const userId = await store(['MUG', 'Stoneware Mug']);
    const answer = llm.enrich.bind(llm);

    vi.spyOn(llm, 'enrich').mockImplementation(async (request) => {
      await prisma.product.updateMany({
        where: { userId, sku: 'MUG' },
        data: { name: 'Porcelain Mug' },
      });

      return answer(request);
    });

    expect(await run(userId, ['MUG'])).toMatchObject({
      enriched: 0,
      superseded: 1,
    });
    expect(await stored(userId)).toEqual({
      MUG: { status: null, category: null, tags: [], error: null },
    });
  });

  it('shows an enrichment made from text the product has since replaced as pending', async () => {
    const userId = await store(['MUG', 'Stoneware Mug']);

    expect((await view(userId)).MUG).toEqual({ status: 'PENDING' });

    await run(userId, ['MUG']);
    await prisma.product.updateMany({
      where: { userId },
      data: { description: 'Now dishwasher safe' },
    });

    expect((await view(userId)).MUG).toEqual({ status: 'PENDING' });
  });

  // A20's handler half: the queue's pause comes from this error, and the run
  // after it has to find nothing half written.
  it("turns a busy model into the queue's pause, and writes nothing", async () => {
    const userId = await store(['DESK', 'Desk [llm:busy]'], ['CHAIR', 'Chair']);

    const refused = await run(userId, ['DESK', 'CHAIR']).catch(
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(JobRateLimitedError);
    expect(refused).toMatchObject({ retryAfterMs: 1000 });
    expect(await stored(userId)).toEqual({
      CHAIR: { status: null, category: null, tags: [], error: null },
      DESK: { status: null, category: null, tags: [], error: null },
    });

    // The fake refuses a product once, as a provider's busy spell passes.
    await expect(run(userId, ['DESK', 'CHAIR'])).resolves.toMatchObject({
      enriched: 2,
    });
  });

  // A21's handler half. The skus each request named, in order.
  const asked = (enrich: { mock: { calls: [LlmRequest][] } }) =>
    enrich.mock.calls.map(([request]) =>
      request.products.map(({ sku }) => sku),
    );

  it('asks nothing about a product already enriched from the text it has', async () => {
    const userId = await store(['MUG', 'Mug'], ['CUP', 'Cup']);

    await run(userId, ['MUG', 'CUP']);

    const before = await stored(userId);
    const enrich = vi.spyOn(llm, 'enrich');

    expect(await run(userId, ['MUG', 'CUP'])).toMatchObject({
      enriched: 0,
      alreadyReady: 2,
    });
    expect(enrich).not.toHaveBeenCalled();
    expect(await stored(userId)).toEqual(before);
  });

  it('asks again about a product whose text changed since, and only it', async () => {
    const userId = await store(['MUG', 'Mug'], ['CUP', 'Cup']);

    await run(userId, ['MUG', 'CUP']);
    await prisma.product.updateMany({
      where: { userId, sku: 'CUP' },
      data: { description: 'Now with a saucer' },
    });

    const enrich = vi.spyOn(llm, 'enrich');

    expect(await run(userId, ['MUG', 'CUP'])).toMatchObject({
      enriched: 1,
      alreadyReady: 1,
    });
    expect(asked(enrich)).toEqual([['CUP']]);
  });

  it('asks again about a product that failed, from the same text', async () => {
    const userId = await store(['LAMP', 'Lamp [llm:malformed]']);

    await run(userId, ['LAMP']);

    const enrich = vi.spyOn(llm, 'enrich');

    expect(await run(userId, ['LAMP'])).toMatchObject({
      failed: 1,
      alreadyReady: 0,
    });
    expect(asked(enrich)).toEqual([['LAMP'], ['LAMP']]);
  });

  // The corrective request is the one most likely to meet a 429, being the
  // second in a row; what the first answered is not paid for twice.
  it('keeps what the first reply answered when the corrective request finds the model busy', async () => {
    const userId = await store(
      ['MUG', 'Mug'],
      ['GADGET', 'Gadget [llm:off-taxonomy]'],
    );
    const real = llm.enrich.bind(llm);
    const enrich = vi
      .spyOn(llm, 'enrich')
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new LlmRateLimitError(1000));
    const skus = ['MUG', 'GADGET'];
    const first = contextOf(userId);

    await expect(handler.run(first.context, { skus })).rejects.toBeInstanceOf(
      JobRateLimitedError,
    );
    expect(await stored(userId)).toMatchObject({
      MUG: { status: 'READY' },
      GADGET: { status: null },
    });

    enrich.mockClear();

    // The run after the hand-back, from where the first got to: it counts MUG
    // as its own, not as found ready.
    const again = contextOf(userId, {
      checkpoint: first.checkpoints.at(-1) as Prisma.JsonValue,
    });

    expect(await handler.run(again.context, { skus })).toMatchObject({
      enriched: 1,
      failed: 1,
      alreadyReady: 0,
    });
    expect(asked(enrich)).toEqual([['GADGET'], ['GADGET']]);
  });

  // D.6: what A21's cost check adds up, reply by reply.
  it('records what every reply used, the corrective one included', async () => {
    const userId = await store(['MUG', 'Mug [llm:malformed-once]']);
    const enrich = vi.spyOn(llm, 'enrich');
    const { context, usages } = contextOf(userId);

    await handler.run(context, { skus: ['MUG'] });

    const replies: LlmReply[] = await Promise.all(
      enrich.mock.results.map(({ value }) => value),
    );

    expect(replies).toHaveLength(2);
    expect(usages).toEqual(
      replies.map(({ tokensIn, tokensOut }) => ({
        tokensIn,
        tokensOut,
        estimatedCostUsd: estimateCostUsd(llm.price, { tokensIn, tokensOut }),
      })),
    );
    expect(
      usages.every(
        ({ tokensIn, tokensOut, estimatedCostUsd }) =>
          tokensIn > 0 && tokensOut > 0 && estimatedCostUsd > 0,
      ),
    ).toBe(true);
  });

  // Not a pause: a provider that is down says nothing of when it will be up,
  // so the attempt fails and the job's retries are what wait (A22).
  it('fails the attempt when the model is down, and writes nothing', async () => {
    const userId = await store(['LAMP', 'Lamp [llm:down]'], ['SOFA', 'Sofa']);
    const { context, usages } = contextOf(userId);

    const failed = await handler
      .run(context, { skus: ['LAMP', 'SOFA'] })
      .catch((error: unknown) => error);

    // Words the owner is shown, not "Internal error".
    expect(failed).toBeInstanceOf(RetryableJobError);
    expect(failed).toMatchObject({
      message: 'The AI model is unavailable: its API answered 503',
    });
    expect(await stored(userId)).toEqual({
      LAMP: { status: null, category: null, tags: [], error: null },
      SOFA: { status: null, category: null, tags: [], error: null },
    });
    expect(usages).toEqual([]);
  });

  // Anything but an outage may be Relay's own mistake, and name a table or a
  // host: it reaches the owner as "Internal error", as any other error does.
  it('leaves an error the provider did not explain as it was thrown', async () => {
    const userId = await store(['VASE', 'Vase']);
    const { context } = contextOf(userId);
    const unexplained = new Error('relation "Product" does not exist');

    vi.spyOn(llm, 'enrich').mockRejectedValueOnce(unexplained);

    await expect(handler.run(context, { skus: ['VASE'] })).rejects.toBe(
      unexplained,
    );
  });

  it('records nothing for a request the model refused as busy', async () => {
    // Its own product: the fake refuses each busy product once a process.
    const userId = await store(['STOOL', 'Stool [llm:busy]']);
    const { context, usages } = contextOf(userId);

    await expect(handler.run(context, { skus: ['STOOL'] })).rejects.toThrow(
      JobRateLimitedError,
    );
    expect(usages).toEqual([]);
  });

  it('clears everything an earlier answer wrote when a later run fails', async () => {
    const userId = await store(['LAMP', 'Acme black lamp']);

    await run(userId, ['LAMP']);
    await prisma.product.updateMany({
      where: { userId },
      data: { name: 'Acme black lamp [llm:malformed]' },
    });
    await run(userId, ['LAMP']);

    expect((await stored(userId)).LAMP).toMatchObject({
      status: 'FAILED',
      category: null,
      tags: [],
    });
    expect((await written(userId)).LAMP).toMatchObject({
      generatedDescription: null,
      others: Array(8).fill(null),
    });
  });

  // The photo (PK, K.7): the stored medium size of an image made for the URL
  // the product has now, sent beside its text.
  describe('the photo', () => {
    const url = (sku: string) => `https://shop.example/${sku}.jpg`;

    // What image.process leaves: the columns, and the file unless `file` is
    // false, as when the file was deleted since.
    const madeImage = async (
      userId: string,
      sku: string,
      { file = true }: { file?: boolean } = {},
    ) => {
      const { id } = await prisma.product.update({
        where: { userId_sku: { userId, sku } },
        data: {
          imageUrl: url(sku),
          imageSourceUrl: url(sku),
          imageStatus: 'READY',
        },
      });
      const bytes = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#2050c0' },
      })
        .webp()
        .toBuffer();

      if (file) {
        await storage.upload(
          productImageKey(userId, id, url(sku), 'medium'),
          Readable.from([bytes]),
          { contentType: 'image/webp' },
        );
      }

      return bytes;
    };

    const sentPhotos = (call: [LlmRequest]) =>
      Object.fromEntries(
        call[0].products.map(({ sku, photo }) => [sku, photo?.data ?? null]),
      );

    it("shows the model a product's photo once it is made, and records the answer as made from it", async () => {
      const userId = await store(['LAMP', 'Acme lamp'], ['MUG', 'Mug']);
      const bytes = await madeImage(userId, 'LAMP');
      const enrich = vi.spyOn(llm, 'enrich');

      await run(userId, ['LAMP', 'MUG']);

      expect(sentPhotos(enrich.mock.calls[0])).toEqual({
        LAMP: bytes.toString('base64'),
        MUG: null,
      });
      expect((await view(userId)).LAMP).toMatchObject({
        status: 'READY',
        tags: expect.arrayContaining(['pictured']),
      });
      expect(
        (
          await prisma.product.findFirstOrThrow({
            where: { userId, sku: 'LAMP' },
          })
        ).enrichmentInputHash,
      ).toBe(
        hashEnrichmentInput({
          name: 'Acme lamp',
          description: null,
          photoUrl: url('LAMP'),
        }),
      );
    });

    it('asks again, with the photo, about a product enriched before its photo was made', async () => {
      const userId = await store(['LAMP', 'Acme lamp']);
      const enrich = vi.spyOn(llm, 'enrich');

      await run(userId, ['LAMP']);
      await madeImage(userId, 'LAMP');
      expect((await view(userId)).LAMP).toEqual({ status: 'PENDING' });

      await run(userId, ['LAMP']);

      expect(enrich).toHaveBeenCalledTimes(2);
      expect(sentPhotos(enrich.mock.calls[1]).LAMP).not.toBeNull();
      expect((await view(userId)).LAMP).toMatchObject({ status: 'READY' });
    });

    it("asks from the text alone when the photo's file is gone, and settles", async () => {
      const userId = await store(['LAMP', 'Acme lamp']);
      await madeImage(userId, 'LAMP', { file: false });
      const enrich = vi.spyOn(llm, 'enrich');

      await run(userId, ['LAMP']);
      await run(userId, ['LAMP']);

      // Asked once: the answer is the one this product's input gets.
      expect(enrich).toHaveBeenCalledOnce();
      expect(sentPhotos(enrich.mock.calls[0])).toEqual({ LAMP: null });
      expect((await view(userId)).LAMP).toMatchObject({ status: 'READY' });
    });

    // A job that started before the photo existed answers from the text; a
    // newer one, made from the photo and paid for, must not be overwritten.
    it.each(['READY', 'FAILED'] as const)(
      'leaves to a newer answer made from the photo a product whose image was made while the model answered (%s)',
      async (outcome) => {
        const userId = await store([
          'LAMP',
          outcome === 'READY' ? 'Acme lamp' : 'Acme lamp [llm:malformed]',
        ]);
        const answer = llm.enrich.bind(llm);

        vi.spyOn(llm, 'enrich').mockImplementationOnce(async (request) => {
          await madeImage(userId, 'LAMP');
          await products.recordEnrichmentReady(
            userId,
            await prisma.product.findFirstOrThrow({
              where: { userId, sku: 'LAMP' },
            }),
            anEnrichment({ tags: ['newer'] }),
          );

          return answer(request);
        });

        expect(await run(userId, ['LAMP'])).toMatchObject({
          enriched: 0,
          failed: 0,
          superseded: 1,
        });
        expect((await view(userId)).LAMP).toMatchObject({
          status: 'READY',
          tags: ['newer'],
        });
      },
    );

    // Every account's photos go out under the server's one key, which a
    // stream of refused images could get suspended for all of them.
    describe("after the model declines an account's photos", () => {
      const refuse = async (userId: string, times: number, at?: Date) => {
        for (let n = 0; n < times; n += 1) {
          await refusals.recordRefusal(userId, at);
        }
      };

      it(`sends that account no photos for the rest of the day after ${PHOTO_REFUSALS_PER_DAY}, and other accounts theirs`, async () => {
        const refused = await store(['LAMP', 'Acme lamp']);
        const other = await store(['LAMP', 'Acme lamp']);

        await madeImage(refused, 'LAMP');
        await madeImage(other, 'LAMP');
        await refuse(refused, PHOTO_REFUSALS_PER_DAY);

        const enrich = vi.spyOn(llm, 'enrich');

        await run(refused, ['LAMP']);
        await run(other, ['LAMP']);

        expect(sentPhotos(enrich.mock.calls[0])).toEqual({ LAMP: null });
        expect(sentPhotos(enrich.mock.calls[1])).toEqual({
          LAMP: expect.any(String),
        });
        // Answered from its text, and recorded as made from the photo it has,
        // as a photo declined is (§6.3d).
        expect((await view(refused)).LAMP).toMatchObject({ status: 'READY' });
      });

      it('counts a request with photos the model declined once, and its corrective request without them not at all', async () => {
        const userId = await store(['ODD', 'Odd lamp [llm:declines-photo]']);

        await madeImage(userId, 'ODD');
        await run(userId, ['ODD']);
        await refuse(userId, PHOTO_REFUSALS_PER_DAY - 2);

        expect(await refusals.photosAllowed(userId)).toBe(true);

        await refuse(userId, 1);

        expect(await refusals.photosAllowed(userId)).toBe(false);
      });

      it("starts each UTC day's count afresh", async () => {
        const userId = await store();
        const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);

        await refuse(userId, PHOTO_REFUSALS_PER_DAY, yesterday);

        expect(await refusals.photosAllowed(userId, yesterday)).toBe(false);
        expect(await refusals.photosAllowed(userId)).toBe(true);
      });
    });

    // One photo a model declines must not fail the products beside it.
    it('sends the corrective request without photos after a refusal', async () => {
      const userId = await store(
        ['ODD', 'Odd lamp [llm:declines-photo]'],
        ['MUG', 'Blue mug'],
      );
      await madeImage(userId, 'ODD');
      await madeImage(userId, 'MUG');
      const enrich = vi.spyOn(llm, 'enrich');

      expect(await run(userId, ['ODD', 'MUG'])).toMatchObject({
        enriched: 2,
        failed: 0,
      });

      expect(enrich).toHaveBeenCalledTimes(2);
      expect(sentPhotos(enrich.mock.calls[0])).toEqual({
        MUG: expect.any(String),
        ODD: expect.any(String),
      });
      expect(sentPhotos(enrich.mock.calls[1])).toEqual({
        MUG: null,
        ODD: null,
      });
    });
  });

  // What one account may send the model in a month, and the whole server in a
  // day (BILLING_SPEC B6): asked before a request, never after.
  describe('what the model may spend', () => {
    const { period } = monthOf(new Date());
    const usedThisMonth = (userId: string) => allowance.usedThisMonth(userId);

    const hasUsed = (userId: string, used: number) =>
      prisma.usageCounter.create({
        data: { userId, period, metric: AI_PRODUCTS, used },
      });

    const quotaOf = (jobId: string) =>
      prisma.sideEffect.findMany({ where: { jobId, kind: 'quota' } });

    // A job of its own, so nothing an earlier run counted lets it through.
    const runAnew = async (userId: string, skus: string[]) => {
      const jobId = await newJob(userId);

      return {
        jobId,
        result: await handler.run(contextOf(userId, { jobId }).context, {
          skus,
        }),
      };
    };

    it('counts the products it sends, once, though the job runs again after a busy model', async () => {
      const userId = await store(
        ['MUG', 'Mug'],
        ['GADGET', 'Gadget [llm:off-taxonomy]'],
      );
      const real = llm.enrich.bind(llm);

      vi.spyOn(llm, 'enrich')
        .mockImplementationOnce(real)
        .mockRejectedValueOnce(new LlmRateLimitError(1000));
      const skus = ['MUG', 'GADGET'];
      const first = contextOf(userId);

      await expect(handler.run(first.context, { skus })).rejects.toBeInstanceOf(
        JobRateLimitedError,
      );
      await handler.run(
        contextOf(userId, {
          checkpoint: first.checkpoints.at(-1) as Prisma.JsonValue,
        }).context,
        { skus },
      );

      expect(await usedThisMonth(userId)).toBe(2);
      expect(await quotaOf(jobs.get(userId)!)).toMatchObject([
        {
          effectKey: `${jobs.get(userId)}:quota`,
          detail: { metric: AI_PRODUCTS, period, amount: 2 },
        },
      ]);
    });

    it('counts no product already enriched from the text it has', async () => {
      const userId = await store(['MUG', 'Mug'], ['CUP', 'Cup']);

      await runAnew(userId, ['MUG']);
      await runAnew(userId, ['MUG', 'CUP']);

      expect(await usedThisMonth(userId)).toBe(2);
    });

    it('refuses a batch the allowance cannot hold, whole, asking the model nothing', async () => {
      const userId = await store(['MUG', 'Mug'], ['CUP', 'Cup']);
      const enrich = vi.spyOn(llm, 'enrich');

      await hasUsed(userId, 99);
      const { jobId, result } = await runAnew(userId, ['MUG', 'CUP']);

      expect(result).toMatchObject({ enriched: 0, failed: 2 });
      expect(enrich).not.toHaveBeenCalled();
      expect(await stored(userId)).toMatchObject({
        MUG: {
          status: 'FAILED',
          error: expect.stringMatching(
            /^The Free plan's AI allowance is used: 100 products a month, 99 used, this batch needs 2\. It resets on 1 [A-Z][a-z]+ \d{4} \(00:00 UTC\)$/,
          ),
        },
        CUP: { status: 'FAILED' },
      });
      expect(await usedThisMonth(userId)).toBe(99);
      expect(await quotaOf(jobId)).toEqual([]);
    });

    it('takes the last of the allowance', async () => {
      const userId = await store(['MUG', 'Mug'], ['CUP', 'Cup']);

      await hasUsed(userId, 98);

      expect((await runAnew(userId, ['MUG', 'CUP'])).result).toMatchObject({
        enriched: 2,
      });
      expect(await usedThisMonth(userId)).toBe(100);
    });

    it("gives a Pro account Pro's allowance", async () => {
      const userId = await store(['MUG', 'Mug']);

      await putOnPlan(prisma, userId, 'PRO');
      await hasUsed(userId, 150);

      expect((await runAnew(userId, ['MUG'])).result).toMatchObject({
        enriched: 1,
      });
    });

    it("refuses every batch once the day's budget is spent, leaving the allowance alone", async () => {
      const userId = await store(['MUG', 'Mug']);
      const enrich = vi.spyOn(llm, 'enrich');

      vi.spyOn(allowance, 'budgetSpent').mockResolvedValue(true);
      await runAnew(userId, ['MUG']);

      expect(enrich).not.toHaveBeenCalled();
      expect((await stored(userId)).MUG).toMatchObject({
        status: 'FAILED',
        error:
          "Relay's AI budget for today is spent; name the product again after 00:00 UTC",
      });
      expect(await usedThisMonth(userId)).toBe(0);
    });

    // B6: a batch the budget refuses does not use the allowance, though an
    // earlier attempt took it before meeting a busy model.
    it('gives back what an earlier attempt counted when the budget then refuses the batch', async () => {
      const userId = await store(['MUG', 'Mug'], ['CUP', 'Cup']);
      const skus = ['MUG', 'CUP'];
      const first = contextOf(userId);

      vi.spyOn(llm, 'enrich').mockRejectedValueOnce(
        new LlmRateLimitError(1000),
      );
      vi.spyOn(allowance, 'budgetSpent')
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);

      await expect(handler.run(first.context, { skus })).rejects.toBeInstanceOf(
        JobRateLimitedError,
      );
      expect(await usedThisMonth(userId)).toBe(2);

      await handler.run(
        contextOf(userId, {
          checkpoint: first.checkpoints.at(-1) as Prisma.JsonValue,
        }).context,
        { skus },
      );

      expect(await usedThisMonth(userId)).toBe(0);
      expect(await quotaOf(jobs.get(userId)!)).toEqual([]);
      expect((await stored(userId)).MUG).toMatchObject({ status: 'FAILED' });
    });

    // The first request was answered, and paid for: what it counted stays
    // counted though the budget refuses the corrective request's next try.
    it('keeps what an earlier attempt counted once the model answered it', async () => {
      const userId = await store(
        ['MUG', 'Mug'],
        ['GADGET', 'Gadget [llm:off-taxonomy]'],
      );
      const skus = ['MUG', 'GADGET'];
      const real = llm.enrich.bind(llm);
      const first = contextOf(userId);

      vi.spyOn(llm, 'enrich')
        .mockImplementationOnce(real)
        .mockRejectedValueOnce(new LlmRateLimitError(1000));
      vi.spyOn(allowance, 'budgetSpent')
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);

      await expect(handler.run(first.context, { skus })).rejects.toBeInstanceOf(
        JobRateLimitedError,
      );
      await handler.run(
        contextOf(userId, {
          checkpoint: first.checkpoints.at(-1) as Prisma.JsonValue,
        }).context,
        { skus },
      );

      expect(await usedThisMonth(userId)).toBe(2);
      expect(await stored(userId)).toMatchObject({
        MUG: { status: 'READY' },
        GADGET: {
          status: 'FAILED',
          error: expect.stringMatching(/^Relay's AI budget for today is spent/),
        },
      });
    });

    // Anthropic may answer, and bill, a request after the worker stopped
    // waiting: counted at its worst, it cannot slip past the day's budget.
    it('records a request that timed out at the most it could have cost, and keeps what it counted', async () => {
      const userId = await store(['MUG', 'Mug']);
      const worstCase = { tokensIn: 3_000, tokensOut: 16_000 };
      const first = contextOf(userId);

      vi.spyOn(llm, 'enrich').mockRejectedValueOnce(
        new LlmTimeoutError(worstCase, 60_000),
      );

      const failed = await handler
        .run(first.context, { skus: ['MUG'] })
        .catch((error: unknown) => error);

      expect(failed).toBeInstanceOf(RetryableJobError);
      expect(failed).toMatchObject({
        message: 'The AI model gave no reply within 60000 ms',
      });
      expect(first.usages).toEqual([
        {
          ...worstCase,
          estimatedCostUsd: estimateCostUsd(llm.price, worstCase),
        },
      ]);

      // The next attempt meets a spent budget: what the timed-out request
      // counted stays counted, as for a request that was answered.
      vi.spyOn(allowance, 'budgetSpent').mockResolvedValue(true);
      await handler.run(contextOf(userId).context, { skus: ['MUG'] });

      expect(await usedThisMonth(userId)).toBe(1);
    });

    // The first request may spend the day's last cent; the corrective one
    // would be paid for too.
    it('asks the budget again before the corrective request', async () => {
      const userId = await store(
        ['MUG', 'Mug'],
        ['GADGET', 'Gadget [llm:off-taxonomy]'],
      );
      const enrich = vi.spyOn(llm, 'enrich');

      vi.spyOn(allowance, 'budgetSpent')
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      await runAnew(userId, ['MUG', 'GADGET']);

      expect(enrich).toHaveBeenCalledOnce();
      expect(await stored(userId)).toMatchObject({
        MUG: { status: 'READY' },
        GADGET: {
          status: 'FAILED',
          error: expect.stringMatching(/^Relay's AI budget for today is spent/),
        },
      });
    });
  });

  // The floor under the handler's own checks: whatever code writes, Postgres
  // holds no category outside the list and no answer without a READY status.
  it.each([
    ['a category outside the list', `"category" = 'gadgets'`],
    ['a category without a status', `"category" = 'kitchen'`],
    ['tags without a status', `"tags" = ARRAY['mug']`],
    [
      'six tags',
      `"enrichmentStatus" = 'READY', "enrichmentInputHash" = 'h', "category" = 'kitchen', "tags" = ARRAY['a','b','c','d','e','f']`,
    ],
    ['an error without a status', `"enrichmentError" = 'why'`],
    ['a status without an input', `"enrichmentStatus" = 'FAILED'`],
  ])('is refused by the database: %s', async (_label, assignments) => {
    const userId = await store(['MUG', 'Stoneware Mug']);

    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "Product" SET ${assignments} WHERE "userId" = $1::uuid`,
        userId,
      ),
    ).rejects.toThrow();
  });
});
