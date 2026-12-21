import 'dotenv/config';
import type { Server } from 'node:http';
import { parse } from 'csv-parse/sync';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { PrismaModule } from '../../src/prisma/prisma.module.js';
import { StorageModule } from '../../src/storage/storage.module.js';
import { StorageService } from '../../src/storage/storage.service.js';
import { ProductsModule } from '../../src/products/products.module.js';
import { BillingModule } from '../../src/billing/billing.module.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { hashEnrichmentInput } from '../../src/enrichment/enrichment-input.js';
import { enrichmentSourceOf } from '../../src/products/product-state.js';
import { ImportCsvJobHandler } from '../../src/jobs/handlers/import-csv/import-csv.handler.js';
import { recordingContext } from '../../src/jobs/engine/job-context.fixture.js';
import { startApp, trackedAccounts } from '../support/http.js';
import { createTestModule, putOnPlan } from '../support/db.js';
import { uploadCsv } from '../support/upload-form.js';

type Row = Omit<Prisma.ProductUncheckedCreateInput, 'userId'>;
type Cells = Record<string, string>;

// The documented columns (§6.3g), not the constant that holds them: a
// client reads these, so changing one is changing the contract.
const COLUMNS = [
  'sku',
  'name',
  'price',
  'currency',
  'description',
  'imageUrl',
  'enrichmentStatus',
  'category',
  'tags',
  'brand',
  'color',
  'material',
  'size',
  'gender',
  'ageGroup',
  'seoTitle',
  'seoDescription',
  'generatedDescription',
  'imageStatus',
];

const AI_COLUMNS = COLUMNS.slice(7, 18);

const photo = 'https://cdn.example/photo.jpg';

const product = (sku: string, columns: Partial<Row> = {}): Row => ({
  sku,
  name: `Product ${sku}`,
  priceCents: 1000,
  currency: 'EUR',
  ...columns,
});

const hashOf = (row: Row) =>
  hashEnrichmentInput(
    enrichmentSourceOf({
      name: row.name,
      description: row.description ?? null,
      imageUrl: row.imageUrl ?? null,
      imageStatus: row.imageStatus ?? null,
      imageSourceUrl: row.imageSourceUrl ?? null,
    }),
  );

// An answer made from what the product has now, every field filled.
const enriched = (row: Row, answer: Partial<Row> = {}): Row => ({
  ...row,
  enrichmentStatus: 'READY',
  enrichmentInputHash: hashOf(row),
  category: 'kitchen',
  tags: ['mug', 'gift'],
  brand: 'Acme',
  color: 'red',
  material: 'ceramic',
  size: '350 ml',
  gender: 'unisex',
  ageGroup: 'adult',
  seoTitle: 'A title',
  seoDescription: 'A description',
  generatedDescription: row.description ? null : 'Written by the model',
  ...answer,
});

const failed = (row: Row): Row => ({
  ...row,
  enrichmentStatus: 'FAILED',
  enrichmentError: 'The reply left this product out',
  enrichmentInputHash: hashOf(row),
});

const imaged = (row: Row, status: 'READY' | 'FAILED' = 'READY'): Row => ({
  ...row,
  imageUrl: photo,
  imageSourceUrl: photo,
  imageStatus: status,
});

// A catalog with something for every filter to tell apart, the state an
// answer is in included.
const CATALOG: Row[] = [
  enriched(product('MUG-RED', { name: 'Red mug', priceCents: 900 })),
  enriched(imaged(product('MUG-BLUE', { name: 'Blue mug', priceCents: 1500 }))),
  enriched(product('LAMP-1', { name: 'Desk lamp', priceCents: 4500 }), {
    category: 'home',
  }),
  enriched(
    product('TEE-1', { name: 'T-shirt', priceCents: 2000, currency: 'USD' }),
    { category: 'apparel', tags: [] },
  ),
  failed(product('MUG-FAILED', { name: 'Odd mug', priceCents: 700 })),
  product('MUG-NEW', { name: 'New mug', priceCents: 500 }),
  imaged(product('PLATE-1', { name: 'Plate', priceCents: 0 }), 'FAILED'),
  product('PLATE-2', {
    name: '50% off plate',
    priceCents: 999_999_999,
    imageUrl: photo,
  }),
  // Enriched while it had another name: the answer is not about it now.
  {
    ...enriched(product('MUG-STALE', { name: 'Old name', priceCents: 1200 })),
    name: 'Renamed mug',
  },
  // Enriched from its text before its photo was made.
  {
    ...enriched(product('VASE-1', { name: 'Vase', priceCents: 3000 })),
    ...imaged(product('VASE-1')),
  },
];

describe('GET /products/export', () => {
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaService;
  let worker: TestingModule;
  let importer: ImportCsvJobHandler;
  const { register, deleteAll } = trackedAccounts('export', () => server);

  const stock = (userId: string, rows: Row[]) =>
    prisma.product.createMany({
      data: rows.map((row) => ({ ...row, userId })),
    });

  // The answer's bytes as they came, the byte order mark included.
  const exportFor = (token: string, query = '') =>
    request(server)
      .get(`/products/export${query && `?${query}`}`)
      .set('Authorization', `Bearer ${token}`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];

        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });

  const exported = async (token: string, query = '') => {
    const res = await exportFor(token, query);

    expect(res.status, String(res.body)).toBe(200);

    const text = (res.body as Buffer).toString('utf8');

    return {
      res,
      text,
      header: (parse(text, { bom: true, toLine: 1 }) as string[][])[0],
      rows: parse(text, { bom: true, columns: true }) as Cells[],
    };
  };

  // Every page of the list, the way a client pages through it.
  const listed = async (token: string, query: string) => {
    const items: Record<string, unknown>[] = [];
    let cursor: string | null = null;

    do {
      const page: request.Response = await request(server)
        .get(`/products?limit=3&${query}${cursor ? `&cursor=${cursor}` : ''}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      items.push(...page.body.data.items);
      cursor = page.body.data.nextCursor;
    } while (cursor);

    return items;
  };

  beforeAll(async () => {
    ({ app, server } = await startApp());
    prisma = app.get(PrismaService);
    worker = await createTestModule({
      imports: [PrismaModule, StorageModule, ProductsModule, BillingModule],
      providers: [ImportCsvJobHandler],
    });
    importer = worker.get(ImportCsvJobHandler);
  });

  afterAll(async () => {
    await deleteAll(prisma);
    await worker?.close();
    await app?.close();
  });

  it('answers a CSV file named for the day, with a byte order mark and the documented columns', async () => {
    const { token, userId } = await register('file');
    await stock(userId, CATALOG);

    const { res, header, rows } = await exported(token);
    const today = new Date().toISOString().slice(0, 10);

    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="products-${today}.csv"`,
    );
    expect([...(res.body as Buffer).subarray(0, 3)]).toEqual([
      0xef, 0xbb, 0xbf,
    ]);
    expect(header).toEqual(COLUMNS);
    expect(rows.map(({ sku }) => sku)).toEqual(
      CATALOG.map(({ sku }) => sku).sort(),
    );
  });

  it('writes a row as the list shows its product, and no answer the list does not show', async () => {
    const { token, userId } = await register('rows');
    await stock(userId, CATALOG);

    const { rows } = await exported(token);
    const items = await listed(token, '');

    expect(rows).toHaveLength(items.length);

    rows.forEach((row, index) => {
      const item = items[index] as {
        sku: string;
        name: string;
        priceCents: number;
        currency: string;
        description: string | null;
        imageUrl: string | null;
        image: { status: string } | null;
        enrichment: {
          status: string;
          category?: string;
          tags?: string[];
          attributes?: Record<string, string | null>;
          seo?: { title: string; description: string };
          generatedDescription?: string | null;
        };
      };
      const { enrichment } = item;
      const ready = enrichment.status === 'READY';

      expect(row, item.sku).toEqual({
        sku: item.sku,
        name: item.name,
        price: (item.priceCents / 100).toFixed(2),
        currency: item.currency,
        description: item.description ?? '',
        imageUrl: item.imageUrl ?? '',
        enrichmentStatus: enrichment.status,
        category: ready ? enrichment.category : '',
        tags: ready ? enrichment.tags!.join(', ') : '',
        brand: ready ? (enrichment.attributes!.brand ?? '') : '',
        color: ready ? (enrichment.attributes!.color ?? '') : '',
        material: ready ? (enrichment.attributes!.material ?? '') : '',
        size: ready ? (enrichment.attributes!.size ?? '') : '',
        gender: ready ? (enrichment.attributes!.gender ?? '') : '',
        ageGroup: ready ? (enrichment.attributes!.ageGroup ?? '') : '',
        seoTitle: ready ? enrichment.seo!.title : '',
        seoDescription: ready ? enrichment.seo!.description : '',
        generatedDescription: ready
          ? (enrichment.generatedDescription ?? '')
          : '',
        imageStatus: item.image?.status ?? '',
      });
    });

    // The two stale answers, and the failed one, are filled in on their rows
    // and must not be written.
    for (const sku of ['MUG-STALE', 'VASE-1', 'MUG-FAILED']) {
      const row = rows.find((cells) => cells.sku === sku)!;

      expect(row.enrichmentStatus, sku).not.toBe('READY');

      for (const column of AI_COLUMNS) {
        expect(row[column], `${sku} ${column}`).toBe('');
      }
    }
  });

  describe('filtered', () => {
    let token: string;

    beforeAll(async () => {
      const account = await register('filtered');

      token = account.token;
      await stock(account.userId, CATALOG);
    });

    // Each against the list across all its pages: what the seller is
    // looking at is what the file holds.
    it.each([
      'q=mug',
      'q=50%25',
      'q=MUG-',
      'priceMin=1000',
      'priceMax=1500',
      'priceMin=900&priceMax=1500',
      'priceMin=0&priceMax=0',
      'currency=usd',
      'enrichment=READY',
      'enrichment=PENDING',
      'enrichment=PENDING&enrichment=FAILED',
      'category=kitchen',
      'category=kitchen&category=home',
      'q=mug&enrichment=READY&currency=EUR',
      'q=mug&priceMax=1000',
      'q=mug&category=kitchen&priceMin=1000',
    ])('exports what the list shows for ?%s', async (query) => {
      const items = await listed(token, query);
      const { rows } = await exported(token, query);

      expect(items.length, 'a filter that tells nothing apart').toBeLessThan(
        CATALOG.length,
      );
      expect(rows.map(({ sku }) => sku)).toEqual(items.map(({ sku }) => sku));
    });

    it('answers the header alone when nothing matches', async () => {
      const { text, rows } = await exported(token, 'q=nothing-like-this');

      expect(rows).toEqual([]);
      expect(text).toBe(`﻿${COLUMNS.join(',')}\n`);
    });
  });

  it('answers the header alone for an empty catalog', async () => {
    const { token } = await register('empty');
    const { text } = await exported(token);

    expect(text).toBe(`﻿${COLUMNS.join(',')}\n`);
  });

  it.each([
    'limit=10',
    'cursor=eyJza3UiOiJBIn0',
    'priceMin=200&priceMax=100',
    'priceMin=1.5',
    'enrichment=DONE',
    'category=gadgets',
    'currency=EURO',
    'sort=sku',
  ])('refuses ?%s as the list would, in a JSON envelope', async (query) => {
    const { token } = await register('refused');
    const res = await request(server)
      .get(`/products/export?${query}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('answers 401 without a session or a key', async () => {
    const res = await request(server).get('/products/export');

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('takes a read key, and not a key that may only write', async () => {
    const { token, userId } = await register('keys');
    // Free holds one key; this needs two.
    await putOnPlan(prisma, userId, 'PRO');
    await stock(userId, CATALOG.slice(0, 2));

    const keyWith = async (scopes: string[]) =>
      (
        await request(server)
          .post('/api-keys')
          .set('Authorization', `Bearer ${token}`)
          .send({ name: scopes.join(' '), scopes })
          .expect(201)
      ).body.data.key as string;

    const { rows } = await exported(await keyWith(['read']));

    expect(rows).toHaveLength(2);
    expect((await exportFor(await keyWith(['write']))).status).toBe(403);
  });

  // The file goes back through the import unchanged, and changes nothing:
  // not a value, not a status, not when the product was last updated.
  it('imports back as the catalog it was made from', async () => {
    const { token, userId } = await register('round-trip');
    const awkward = [
      'Comma, "quotes" and a backslash \\',
      'Line\nbreak, tab\t, return\r\nand a form feed\f inside',
      'Accents é ü, CJK 漢字, emoji 😀, U+2028   inside',
      '=HYPERLINK("https://evil.example")',
      '-5% off',
      '+1 gift',
      '@home',
      '＝SUM(A1)',
      "'tis the season",
    ];

    await stock(userId, [
      ...CATALOG,
      ...awkward.map((text, n) =>
        enriched(
          product(`AWKWARD-${n}`, {
            name: text,
            description: text,
            currency: 'GBP',
          }),
        ),
      ),
      product('=FORMULA-SKU', { description: '@mention' }),
      product('NO-DESCRIPTION', { description: null, priceCents: 1 }),
    ]);

    const catalog = () =>
      prisma.product.findMany({ where: { userId }, orderBy: { sku: 'asc' } });
    const before = await catalog();
    const { text, rows } = await exported(token);

    expect(rows).toHaveLength(before.length);

    const key = await uploadCsv(server, token, text);
    const { context } = recordingContext({ userId, client: prisma });

    expect(await importer.run(context, { key })).toEqual({
      rows: before.length,
      imported: before.length,
      invalid: 0,
      invalidSamples: [],
    });
    expect(await catalog()).toEqual(before);
  });

  // The Pro plan's whole catalog, every description at its longest and every
  // image made: one request, no link signed.
  it('exports 5 000 products in one request, signing no image link', async () => {
    const { token, userId } = await register('pro');
    const description = 'Long description. '.repeat(278).slice(0, 5000);
    const signing = vi.spyOn(app.get(StorageService), 'signDownload');

    await putOnPlan(prisma, userId, 'PRO');
    await stock(
      userId,
      Array.from({ length: 5000 }, (_, n) =>
        enriched(
          imaged(product(`SKU-${String(n).padStart(5, '0')}`, { description })),
        ),
      ),
    );

    const started = performance.now();
    const { rows } = await exported(token);
    const seconds = (performance.now() - started) / 1000;

    expect(rows).toHaveLength(5000);
    expect(new Set(rows.map(({ sku }) => sku)).size).toBe(5000);
    expect(rows.at(-1)).toMatchObject({
      sku: 'SKU-04999',
      enrichmentStatus: 'READY',
      imageStatus: 'READY',
      description,
    });
    expect(signing).not.toHaveBeenCalled();
    expect(seconds).toBeLessThan(10);

    signing.mockRestore();
  });
});
