import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { PrismaModule } from '../../src/prisma/prisma.module.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { StorageModule } from '../../src/storage/storage.module.js';
import { StorageService } from '../../src/storage/storage.service.js';
import { parse as parseCsv } from 'csv-parse/sync';
import {
  errorReportKey,
  mintUploadKey,
} from '../../src/storage/object-keys.js';
import { ProductsModule } from '../../src/products/products.module.js';
import { BillingModule } from '../../src/billing/billing.module.js';
import { PLAN_LIMITS } from '../../src/billing/plans.js';
import type { Plan } from '../../src/generated/prisma/enums.js';
import { ImportCsvJobHandler } from '../../src/jobs/handlers/import-csv/import-csv.handler.js';
import { JobCancelledError } from '../../src/jobs/engine/job-handler.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { recordingContext } from '../../src/jobs/engine/job-context.fixture.js';
import { TerminalJobError } from '../../src/common/errors/app-error.js';
import { postUploadForm } from '../support/upload-form.js';
import { hashEnrichmentInput } from '../../src/enrichment/enrichment-input.js';
import {
  createTestModule,
  createThrowawayUser,
  putOnPlan,
  deleteUsers,
} from '../support/db.js';

// The handler against what it really reads and writes: a file in the dev
// bucket (D29) and the Product table. Each file is uploaded the way a client
// would, under a key minted for its test user.
describe('the import.csv handler', () => {
  let prisma: PrismaService;
  let storage: StorageService;
  let handler: ImportCsvJobHandler;
  const users: string[] = [];

  // On Pro unless a test says otherwise: most files here are larger than
  // Free's 500 products.
  const store = async (plan: Plan = 'PRO') => {
    const userId = await createThrowawayUser(prisma, 'import');

    users.push(userId);
    await putOnPlan(prisma, userId, plan);

    return userId;
  };

  const upload = async (
    userId: string,
    csv: string,
    key = mintUploadKey(userId),
  ) => {
    const slip = await storage.signUpload(key, 5 * 1024 * 1024, 60);
    const response = await postUploadForm(slip, csv);

    expect(response.status).toBe(204);

    return key;
  };

  const run = (
    userId: string,
    key: string,
    options: {
      stopAfterChecks?: number;
      checkpoint?: Prisma.JsonValue;
      pipelineId?: string;
    } = {},
  ) => {
    const recorded = recordingContext({ userId, client: prisma, ...options });

    return {
      ...recorded,
      result: handler.run(recorded.context, { key }),
    };
  };

  // The report as a seller would open it: undefined when none was written.
  const reportOf = async (userId: string) => {
    // 'a-job' is the job id every recording context carries.
    const opened = await storage.openStream(errorReportKey(userId, 'a-job'));

    if (typeof opened === 'string') {
      return undefined;
    }

    const text = Buffer.concat(await opened.body.toArray()).toString('utf8');

    return {
      text,
      rows: parseCsv(text, { bom: true, columns: true }) as Record<
        string,
        string
      >[],
    };
  };

  const catalog = (userId: string) =>
    prisma.product.findMany({ where: { userId }, orderBy: { sku: 'asc' } });

  const rowsOf = (count: number) =>
    [
      'sku,name,price,currency',
      ...Array.from(
        { length: count },
        (_, index) => `SKU-${index},Product ${index},1.00,EUR`,
      ),
    ].join('\n');

  beforeAll(async () => {
    const moduleRef = await createTestModule({
      imports: [PrismaModule, StorageModule, ProductsModule, BillingModule],
      providers: [ImportCsvJobHandler],
    });

    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StorageService);
    handler = moduleRef.get(ImportCsvJobHandler);
  });

  afterAll(async () => {
    await deleteUsers(prisma, users);
    await prisma.$disconnect();
  });

  it('writes the valid rows and counts the bad ones by their line in the file', async () => {
    const userId = await store();
    const key = await upload(
      userId,
      [
        'sku,name,price,currency,description,imageUrl,weight',
        'A-1,Mug,8.99,eur,A mug,https://example.com/a.jpg,300',
        'B-2,,5,EUR,,,',
        'C-3,Plate,abc,EUR',
        'D-4,Bowl,12.5,usd',
      ].join('\n'),
    );

    expect(await run(userId, key).result).toEqual({
      rows: 4,
      imported: 2,
      invalid: 2,
      invalidSamples: [
        { line: 3, reason: expect.stringMatching(/^name:/) },
        { line: 4, reason: expect.stringMatching(/^price:/) },
      ],
    });

    expect(await catalog(userId)).toMatchObject([
      {
        sku: 'A-1',
        name: 'Mug',
        description: 'A mug',
        priceCents: 899,
        currency: 'EUR',
        imageUrl: 'https://example.com/a.jpg',
      },
      { sku: 'D-4', priceCents: 1250, currency: 'USD', description: null },
    ]);
  });

  it('writes in batches of 500 and reports progress after each one', async () => {
    const userId = await store();
    const key = await upload(userId, rowsOf(1201));

    const { result, reports, checks } = run(userId, key);

    expect(await result).toMatchObject({ rows: 1201, imported: 1201 });
    expect(reports.map((report) => report.processed)).toEqual([
      500, 1000, 1201,
    ]);
    // Asked after each full batch, not after the last partial one: by then
    // the import is finished, and stopping would only discard the answer.
    expect(checks()).toBe(2);
    expect(await catalog(userId)).toHaveLength(1201);
  });

  it('stops at a batch boundary when asked, keeping the batches already written', async () => {
    const userId = await store();
    const key = await upload(userId, rowsOf(1201));

    await expect(
      run(userId, key, { stopAfterChecks: 1 }).result,
    ).rejects.toBeInstanceOf(JobCancelledError);

    expect(await catalog(userId)).toHaveLength(1000);
  });

  // What A14 and A15 rest on: running the same file again leaves the catalog
  // exactly as one run did.
  it('leaves the catalog unchanged when the same file is imported again', async () => {
    const userId = await store();
    const key = await upload(userId, rowsOf(30));

    // updatedAt moves, and only it: the rows are rewritten with the same
    // values, in place, under the same ids.
    const withoutUpdatedAt = async () =>
      (await catalog(userId)).map(
        ({ updatedAt: _updatedAt, ...product }) => product,
      );

    await run(userId, key).result;
    const first = await withoutUpdatedAt();

    await run(userId, key).result;

    expect(await withoutUpdatedAt()).toEqual(first);
  });

  it('reads a header in any case, after a byte-order mark', async () => {
    const userId = await store();
    const key = await upload(userId, '﻿SKU,NAME,PRICE,CURRENCY\nA-1,Mug,1,EUR');

    expect(await run(userId, key).result).toMatchObject({ imported: 1 });
  });

  it.each([
    ['without a required column', 'sku,name,currency\nA-1,Mug,EUR', /price/],
    [
      'that is not valid CSV',
      'sku,name,price,currency\n"A-1,Mug,1,EUR',
      /not valid CSV/,
    ],
  ])(
    'fails for good on a file %s, writing nothing',
    async (_label, csv, reason) => {
      const userId = await store();
      const key = await upload(userId, csv);

      const failure = run(userId, key).result;

      await expect(failure).rejects.toBeInstanceOf(TerminalJobError);
      await expect(failure).rejects.toThrow(reason);
      expect(await catalog(userId)).toEqual([]);
    },
  );

  it("refuses a key under another account's prefix", async () => {
    const userId = await store();
    const theirs = mintUploadKey(randomUUID());

    await expect(run(userId, theirs).result).rejects.toThrow(/another account/);
  });

  it('fails for good when the file is no longer there', async () => {
    const userId = await store();

    await expect(run(userId, mintUploadKey(userId)).result).rejects.toThrow(
      /no longer exists/,
    );
  });

  describe('the error report', () => {
    it('lists every bad row by its line in the file, with what it held', async () => {
      const userId = await store();
      const key = await upload(
        userId,
        [
          'sku,name,price,currency,description',
          // A quoted newline: this record spans lines 2 and 3, so every line
          // after it is one more than its record number.
          'A-1,Mug,8.99,EUR,"two',
          'lines"',
          'B-2,,5,EUR,',
          'C-3,"=HYPERLINK(""https://evil.example"")",abc,EUR,',
          'D-4,Bowl,1,EUR,',
          'E-5,Plate,2,EUR,',
          'F-6,Cup,3,EUR,',
        ].join('\n'),
      );

      expect(await run(userId, key).result).toMatchObject({
        imported: 4,
        invalid: 2,
      });

      const report = await reportOf(userId);

      expect(report?.rows).toEqual([
        {
          line: '4',
          reason: expect.stringMatching(/^name:/),
          sku: 'B-2',
          name: '',
          price: '5',
          currency: 'EUR',
          description: '',
          imageUrl: '',
        },
        expect.objectContaining({
          line: '5',
          reason: expect.stringMatching(/^price:/),
          // Escaped, so a spreadsheet shows it rather than running it.
          name: `'=HYPERLINK("https://evil.example")`,
        }),
      ]);
      // Excel needs it to read the file as UTF-8.
      expect(report?.text.startsWith('\uFEFF')).toBe(true);
    });

    // About 1.5 MB of bad rows, far more than the streams between the file
    // and the report buffer, so the pass that writes the report is left
    // waiting on a reader that has gone. The attempt fails either way; what
    // matters is that the pass is torn down, or the download it reads would
    // stay open for the life of the worker. A small file would prove nothing:
    // the parser takes all of it into its buffer and the download ends anyway.
    it('closes the file when S3 stops taking the report', async () => {
      const userId = await store();
      const key = await upload(
        userId,
        [
          ...rowsOf(100).split('\n'),
          ...Array.from({ length: 100_000 }, (_, index) => `X-${index},,1,EUR`),
        ].join('\n'),
      );

      const reads: Readable[] = [];
      const openStream = storage.openStream.bind(storage);

      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      vi.spyOn(storage, 'openStream').mockImplementation(async (...args) => {
        const opened = await openStream(...args);

        if (typeof opened !== 'string') {
          reads.push(opened.body);
        }

        return opened;
      });
      vi.spyOn(storage, 'upload').mockRejectedValueOnce(
        new Error('S3 is down'),
      );

      await expect(run(userId, key).result).rejects.toThrow('S3 is down');

      // The second read is the report's, stopped before its end.
      expect(reads).toHaveLength(2);
      await vi.waitFor(() => {
        expect(reads[1]?.destroyed).toBe(true);
      });
      expect(reads[1]?.readableEnded).toBe(false);
    });

    it('is not written when every row is valid', async () => {
      const userId = await store();
      const key = await upload(userId, rowsOf(10));

      await run(userId, key).result;

      expect(await reportOf(userId)).toBeUndefined();
    });
  });

  describe('a file that is mostly invalid', () => {
    // Prices with decimal commas, as a European spreadsheet exports them.
    const commaPrices = (count: number) =>
      Array.from(
        { length: count },
        (_, index) => `C-${index},Product ${index},"19,99",EUR`,
      );

    it('fails for good on its opening rows, writing nothing', async () => {
      const userId = await store();
      const key = await upload(
        userId,
        [
          'sku,name,price,currency',
          ...commaPrices(60),
          ...rowsOf(1000).split('\n').slice(1),
        ].join('\n'),
      );

      const failure = run(userId, key).result;

      await expect(failure).rejects.toMatchObject({
        reason: 'IMPORT_MOSTLY_INVALID',
        message: expect.stringMatching(
          /^60 of the first 100 rows are invalid \(line 2: price:/,
        ),
      });
      expect(await catalog(userId)).toEqual([]);
      expect(await reportOf(userId)).toBeUndefined();
    });

    it('judges a file shorter than that whole', async () => {
      const userId = await store();
      const key = await upload(
        userId,
        ['sku,name,price,currency', ...commaPrices(2), 'A-1,Mug,1,EUR'].join(
          '\n',
        ),
      );

      await expect(run(userId, key).result).rejects.toMatchObject({
        reason: 'IMPORT_MOSTLY_INVALID',
      });
      expect(await catalog(userId)).toEqual([]);
    });

    it('judges only the opening rows: later bad rows are reported, not fatal', async () => {
      const userId = await store();
      const key = await upload(
        userId,
        [...rowsOf(100).split('\n'), ...commaPrices(150)].join('\n'),
      );

      expect(await run(userId, key).result).toMatchObject({
        imported: 100,
        invalid: 150,
      });
      expect((await reportOf(userId))?.rows).toHaveLength(150);
    });
  });

  describe('resuming from a checkpoint', () => {
    // One bad row ahead of the first batch, so the counts a resume carries
    // forward are not all equal to the row count.
    const csv = [
      'sku,name,price,currency',
      'BAD,Broken,abc,EUR',
      ...Array.from(
        { length: 1200 },
        (_, index) => `SKU-${index},Product ${index},1.00,EUR`,
      ),
    ].join('\n');

    // Stopped after its second batch: 1 000 products written, and the
    // checkpoint those two batches committed.
    const interrupted = async () => {
      const userId = await store();
      const key = await upload(userId, csv);
      const first = run(userId, key, { stopAfterChecks: 1 });

      await expect(first.result).rejects.toBeInstanceOf(JobCancelledError);

      return {
        userId,
        key,
        checkpoint: first.checkpoints.at(-1) as Prisma.JsonValue,
      };
    };

    it('records how far each committed batch reaches', async () => {
      const userId = await store();
      const key = await upload(userId, csv);
      const { result, checkpoints } = run(userId, key);

      await result;

      expect(checkpoints).toEqual([
        expect.objectContaining({ records: 501, imported: 500, invalid: 1 }),
        expect.objectContaining({ records: 1001, imported: 1000, invalid: 1 }),
        expect.objectContaining({ records: 1201, imported: 1200, invalid: 1 }),
      ]);
      expect(checkpoints[0]).toMatchObject({
        etag: expect.stringMatching(/^".+"$/),
        invalidSamples: [{ line: 2, reason: expect.stringMatching(/^price:/) }],
      });
    });

    it('skips what the checkpoint covers and still reports the whole file', async () => {
      const { userId, key, checkpoint } = await interrupted();
      const before = await catalog(userId);

      expect(before).toHaveLength(1000);

      const second = run(userId, key, { checkpoint });

      expect(await second.result).toEqual({
        rows: 1201,
        imported: 1200,
        invalid: 1,
        invalidSamples: [{ line: 2, reason: expect.stringMatching(/^price:/) }],
      });

      // The proof it resumed rather than restarted: the 1 000 products the
      // first run wrote were not written again.
      const after = await catalog(userId);
      const rewritten = before.filter(
        (product) =>
          after.find(({ sku }) => sku === product.sku)?.updatedAt.getTime() !==
          product.updatedAt.getTime(),
      );

      expect(after).toHaveLength(1200);
      expect(rewritten).toEqual([]);
      expect(second.reports.map((report) => report.processed)).toEqual([
        1001, 1201,
      ]);
      expect(second.lines).toContain('resuming after record 1001');

      // The bad row sits before the checkpoint, where this run never looked;
      // the report lists it all the same.
      expect((await reportOf(userId))?.rows).toEqual([
        expect.objectContaining({ line: '2', sku: 'BAD' }),
      ]);
    });

    it('fails for good when the file was replaced after the import began', async () => {
      const { userId, key, checkpoint } = await interrupted();

      // The upload slip is reusable until it expires, so the same key can be
      // given different bytes; resuming would skip 1 001 records of a file
      // nobody imported.
      await upload(userId, rowsOf(1500), key);

      await expect(run(userId, key, { checkpoint }).result).rejects.toThrow(
        /replaced after this import began/,
      );
      expect(await catalog(userId)).toHaveLength(1000);
    });

    it('imports from the top when the checkpoint cannot be read', async () => {
      const { userId, key } = await interrupted();

      const again = run(userId, key, { checkpoint: { phase: 'extract' } });

      expect(await again.result).toMatchObject({ rows: 1201, imported: 1200 });
      expect(again.lines).toContain(
        'checkpoint unreadable; importing from the top',
      );
    });
  });

  // §6.3e: an import that belongs to a pipeline ends by handing its products
  // on, as batches of the stages each still needs.
  // D32: the store's images never expire, so the store itself is bounded.
  describe("past the store's limit", () => {
    const OVER =
      "The store already holds the most products the Pro plan allows (5000); this row's sku would be another";

    it('updates what the store has, imports new rows while there is room, and reports the rest by line', async () => {
      const userId = await store();

      await prisma.product.createMany({
        data: Array.from({ length: PLAN_LIMITS.PRO.products - 2 }, (_, n) => ({
          userId,
          sku: n === 0 ? 'KNOWN' : `HELD-${n}`,
          name: 'Held',
          priceCents: 100,
          currency: 'EUR',
        })),
      });

      const key = await upload(
        userId,
        [
          'sku,name,price,currency',
          'N-1,New one,1,EUR',
          'BAD,,x,EUR',
          'N-2,New two,1,EUR',
          'KNOWN,Renamed,1,EUR',
          'N-3,New three,1,EUR',
          'N-4,New four,1,EUR',
        ].join('\n'),
      );

      expect(await run(userId, key).result).toMatchObject({
        rows: 6,
        imported: 3,
        invalid: 3,
        invalidSamples: [
          { line: 3, reason: expect.stringMatching(/^name:/) },
          { line: 6, reason: OVER },
          { line: 7, reason: OVER },
        ],
      });
      expect(
        await prisma.product.findFirst({ where: { userId, sku: 'KNOWN' } }),
      ).toMatchObject({ name: 'Renamed' });

      // In the file's order, the invalid row and the refused ones together.
      expect(
        (await reportOf(userId))?.rows.map(({ line, sku, reason }) => ({
          line,
          sku,
          over: reason === OVER,
        })),
      ).toEqual([
        { line: '3', sku: 'BAD', over: false },
        { line: '6', sku: 'N-3', over: true },
        { line: '7', sku: 'N-4', over: true },
      ]);
    });

    it("holds a Free store to Free's limit, naming the plan", async () => {
      const userId = await store('FREE');

      await prisma.product.createMany({
        data: Array.from({ length: PLAN_LIMITS.FREE.products - 1 }, (_, n) => ({
          userId,
          sku: `HELD-${n}`,
          name: 'Held',
          priceCents: 100,
          currency: 'EUR',
        })),
      });

      const key = await upload(
        userId,
        ['sku,name,price,currency', 'N-1,One,1,EUR', 'N-2,Two,1,EUR'].join(
          '\n',
        ),
      );

      expect(await run(userId, key).result).toMatchObject({
        imported: 1,
        invalidSamples: [
          {
            line: 3,
            reason:
              "The store already holds the most products the Free plan allows (500); this row's sku would be another",
          },
        ],
      });
      expect(await prisma.product.count({ where: { userId } })).toBe(
        PLAN_LIMITS.FREE.products,
      );
    });

    it('carries the count of refused rows across a resume', async () => {
      const userId = await store();

      // One place left, and the file's second half already in the store: the
      // resumed attempt refuses nothing, so only what the first attempt
      // recorded can tell the report to look for refused rows.
      await prisma.product.createMany({
        data: Array.from({ length: PLAN_LIMITS.PRO.products - 1 }, (_, n) => ({
          userId,
          sku: n < 500 ? `SKU-${500 + n}` : `HELD-${n}`,
          name: 'Held',
          priceCents: 100,
          currency: 'EUR',
        })),
      });

      const key = await upload(userId, rowsOf(1000));
      // Stopped after its first batch, which takes the last place.
      const first = run(userId, key, { stopAfterChecks: 0 });

      await expect(first.result).rejects.toBeInstanceOf(JobCancelledError);

      const again = run(userId, key, {
        checkpoint: first.checkpoints.at(-1) as Prisma.JsonValue,
      });

      expect(await again.result).toMatchObject({ imported: 501, invalid: 499 });
      expect((await reportOf(userId))?.rows).toHaveLength(499);
    });

    // An upgrade between the refusal and the report: the rows were refused
    // under Free, and a report naming Pro's 5 000 would not explain why.
    it('names the plan the rows were refused under, though the plan changed before the report', async () => {
      const userId = await store('FREE');

      await prisma.product.createMany({
        data: Array.from({ length: PLAN_LIMITS.FREE.products - 1 }, (_, n) => ({
          userId,
          sku: `HELD-${n}`,
          name: 'Held',
          priceCents: 100,
          currency: 'EUR',
        })),
      });

      const key = await upload(userId, rowsOf(1000));
      // Stopped after its first batch, which takes the last place on Free.
      const first = run(userId, key, { stopAfterChecks: 0 });

      await expect(first.result).rejects.toBeInstanceOf(JobCancelledError);
      await putOnPlan(prisma, userId, 'PRO');

      const again = run(userId, key, {
        checkpoint: first.checkpoints.at(-1) as Prisma.JsonValue,
      });

      expect(await again.result).toMatchObject({ imported: 501, invalid: 499 });
      expect(
        new Set((await reportOf(userId))?.rows.map(({ reason }) => reason)),
      ).toEqual(
        new Set([
          "The store already holds the most products the Free plan allows (500); this row's sku would be another",
        ]),
      );
    });
  });

  describe('in a pipeline', () => {
    const PIPELINE = 'a-pipeline';

    it('fans out the products of its valid rows, in file order, each once, to the stages they need', async () => {
      const userId = await store();

      // Enriched already for the text the file gives it again.
      await prisma.product.create({
        data: {
          userId,
          sku: 'C-3',
          name: 'Desk',
          priceCents: 100,
          currency: 'EUR',
          enrichmentStatus: 'READY',
          category: 'home',
          enrichmentInputHash: hashEnrichmentInput({
            name: 'Desk',
            description: null,
            photoUrl: null,
          }),
        },
      });

      const key = await upload(
        userId,
        [
          'sku,name,price,currency,imageUrl',
          'B-1,Lamp,1,EUR,https://shop.example/b.jpg',
          'A-2,Chair,1,EUR,',
          'BAD,,x,EUR,',
          'C-3,Desk,1,EUR,',
          'B-1,Lamp,1,EUR,https://shop.example/b.jpg',
        ].join('\n'),
      );

      const { result, fannedOut } = run(userId, key, { pipelineId: PIPELINE });

      expect(await result).toMatchObject({ imported: 3, invalid: 1 });
      // B-1 is enriched by its image batch, once its photo exists (K.8).
      expect(fannedOut).toEqual([
        [
          {
            stage: 'enrich',
            type: 'ai.enrich',
            payload: { skus: ['A-2'] },
          },
          {
            stage: 'images',
            type: 'image.process',
            payload: { skus: ['B-1'] },
          },
        ],
      ]);
    });

    it('fans out the rows before its checkpoint too, when it resumes', async () => {
      const userId = await store();
      const key = await upload(userId, rowsOf(1200));
      const first = run(userId, key, {
        pipelineId: PIPELINE,
        stopAfterChecks: 1,
      });

      await expect(first.result).rejects.toBeInstanceOf(JobCancelledError);
      expect(first.fannedOut).toEqual([]);

      const again = run(userId, key, {
        pipelineId: PIPELINE,
        checkpoint: first.checkpoints.at(-1) as Prisma.JsonValue,
      });

      await again.result;

      const skus = again.fannedOut
        .flat()
        .flatMap(({ payload }) => ('skus' in payload ? payload.skus : []));

      expect(skus).toHaveLength(1200);
      expect(skus.slice(0, 2)).toEqual(['SKU-0', 'SKU-1']);
      expect(skus.at(-1)).toBe('SKU-1199');
    });

    // A file of one partial batch: the loop never reaches a boundary to look
    // for the request, so only the look before the fan-out sees it.
    it('fans out nothing when asked to stop during its last batch', async () => {
      const userId = await store();
      const key = await upload(userId, rowsOf(300));
      const { result, fannedOut } = run(userId, key, {
        pipelineId: PIPELINE,
        stopAfterChecks: 0,
      });

      await expect(result).rejects.toBeInstanceOf(JobCancelledError);
      expect(fannedOut).toEqual([]);
    });

    it('fans out nothing when it belongs to no pipeline', async () => {
      const userId = await store();
      const key = await upload(userId, rowsOf(3));
      const { result, fannedOut } = run(userId, key);

      await result;

      expect(fannedOut).toEqual([]);
    });
  });
});
