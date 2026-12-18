import 'dotenv/config';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { hashEnrichmentInput } from '../../src/enrichment/enrichment-input.js';
import { enrichmentSourceOf } from '../../src/products/product-state.js';
import { startApp, trackedAccounts } from '../support/http.js';

type Row = Omit<Prisma.ProductUncheckedCreateInput, 'userId'>;

// What a READY answer always carries, so the list can show it.
const answered = {
  enrichmentStatus: 'READY',
  category: 'kitchen',
  seoTitle: 'A title',
  seoDescription: 'A description',
} as const;

// The hash a product's answer is stored with when it was made from what the
// product has now.
const madeFromNow = (row: Row) =>
  hashEnrichmentInput(
    enrichmentSourceOf({
      name: row.name,
      description: row.description ?? null,
      imageUrl: row.imageUrl ?? null,
      imageStatus: row.imageStatus ?? null,
      imageSourceUrl: row.imageSourceUrl ?? null,
    }),
  );

const product = (sku: string, columns: Partial<Row> = {}): Row => ({
  sku,
  name: `Product ${sku}`,
  priceCents: 1000,
  currency: 'EUR',
  ...columns,
});

// Enriched for what it has now: READY, or FAILED with `failed`.
const enriched = (row: Row, failed = false): Row =>
  failed
    ? {
        ...row,
        enrichmentStatus: 'FAILED',
        enrichmentError: 'The reply left this product out',
        enrichmentInputHash: madeFromNow(row),
      }
    : { ...answered, ...row, enrichmentInputHash: madeFromNow(row) };

const photo = 'https://cdn.example/photo.jpg';
const imaged = (row: Row): Row => ({
  ...row,
  imageUrl: photo,
  imageSourceUrl: photo,
  imageStatus: 'READY',
});

describe('GET /products, filtered', () => {
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaService;
  const { register, deleteAll } = trackedAccounts('filters', () => server);

  const stock = (userId: string, rows: Row[]) =>
    prisma.product.createMany({
      data: rows.map((row) => ({ ...row, userId })),
    });

  const list = async (token: string, query: string) => {
    const { status, body } = await request(server)
      .get(`/products?${query}`)
      .set('Authorization', `Bearer ${token}`);

    expect(status, JSON.stringify(body)).toBe(200);

    return {
      skus: body.data.items.map(({ sku }: { sku: string }) => sku),
      statuses: Object.fromEntries(
        body.data.items.map(
          ({
            sku,
            enrichment,
          }: {
            sku: string;
            enrichment: { status: string };
          }) => [sku, enrichment.status],
        ),
      ),
      total: body.data.total as number,
      nextCursor: body.data.nextCursor as string | null,
    };
  };

  beforeAll(async () => {
    ({ app, server } = await startApp());
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await deleteAll(prisma);
    await app?.close();
  });

  // The filter works the state out in SQL, from the stored hash; the list
  // works it out in TypeScript. Text that JSON has to escape is where the two
  // could part, so every awkward character a seller's file can hold is here.
  describe('by enrichment, as the list reports it', () => {
    const awkward = [
      'Quote " and backslash \\ and slash /',
      'Line\nbreak, tab\t, return\r, and \b \f',
      'Control \u0001 \u001f and delete \u007f',
      'Accents é ü, CJK 漢字, emoji 😀, and U+2028   U+2029  ',
      '<script>alert(1)</script> & </p>',
    ];
    const old = product('STALE-VERSION');
    const renamed = product('STALE-NAME');
    const shownNoPhoto = product('STALE-PHOTO', {});
    const rows: [Row, 'PENDING' | 'READY' | 'FAILED'][] = [
      [product('NEVER'), 'PENDING'],
      [enriched(product('READY-PLAIN')), 'READY'],
      [enriched(product('READY-NO-DESC', { description: null })), 'READY'],
      ...awkward.map((text, n): [Row, 'READY'] => [
        enriched(
          product(`READY-AWKWARD-${n}`, { name: text, description: text }),
        ),
        'READY',
      ]),
      [enriched(imaged(product('READY-PHOTO'))), 'READY'],
      [
        enriched(
          imaged(
            product('READY-PHOTO-AWKWARD', { imageUrl: `${photo}?q="a\\b"` }),
          ),
        ),
        'READY',
      ],
      // Enriched from its text before its photo was made.
      [
        {
          ...imaged(shownNoPhoto),
          ...answered,
          enrichmentInputHash: madeFromNow(shownNoPhoto),
        },
        'PENDING',
      ],
      // A new image URL whose sizes aren't made yet: still the text alone.
      [
        enriched(
          product('READY-URL-CHANGED', {
            imageUrl: 'https://cdn.example/new.jpg',
            imageSourceUrl: photo,
            imageStatus: 'READY',
          }),
        ),
        'READY',
      ],
      [
        enriched(
          product('READY-IMAGE-FAILED', {
            imageUrl: photo,
            imageSourceUrl: photo,
            imageStatus: 'FAILED',
            imageError: 'The server answered 404',
          }),
        ),
        'READY',
      ],
      [
        {
          ...renamed,
          ...answered,
          enrichmentInputHash: madeFromNow({ ...renamed, name: 'Old name' }),
        },
        'PENDING',
      ],
      [
        {
          ...old,
          ...answered,
          // The same input, hashed under an older version of the instructions.
          enrichmentInputHash: createHash('sha256')
            .update(JSON.stringify([3, old.name, null, null]))
            .digest('hex'),
        },
        'PENDING',
      ],
      [enriched(product('FAILED-NOW'), true), 'FAILED'],
      [
        {
          ...enriched(product('FAILED-STALE'), true),
          name: 'Renamed since',
        },
        'PENDING',
      ],
    ];
    let token: string;

    beforeAll(async () => {
      const account = await register('state');

      token = account.token;
      await stock(
        account.userId,
        rows.map(([row]) => row),
      );
    });

    it('reports each product in the state the case expects', async () => {
      const { statuses } = await list(token, 'limit=100');

      expect(statuses).toEqual(
        Object.fromEntries(rows.map(([row, state]) => [row.sku, state])),
      );
    });

    it.each(['PENDING', 'READY', 'FAILED'])(
      'finds with ?enrichment=%s exactly the products the list reports so',
      async (state) => {
        const { statuses } = await list(token, 'limit=100');
        const reported = Object.keys(statuses)
          .filter((sku) => statuses[sku] === state)
          .sort();
        const found = await list(token, `enrichment=${state}&limit=100`);

        expect(found.skus).toEqual(reported);
        expect(found.total).toBe(reported.length);
        expect(Object.values(found.statuses).every((s) => s === state)).toBe(
          true,
        );
      },
    );

    it('finds the products in any of several states', async () => {
      const { total } = await list(token, 'limit=100');
      const both = await list(
        token,
        'enrichment=READY&enrichment=FAILED&limit=100',
      );
      const pending = await list(token, 'enrichment=PENDING&limit=100');

      expect(both.total + pending.total).toBe(total);
      expect(new Set(Object.values(both.statuses))).toEqual(
        new Set(['READY', 'FAILED']),
      );
    });

    // A category is a READY answer's: one the list no longer reports, after
    // the product's text changed, matches no category.
    it('finds by category only the products whose answer still stands', async () => {
      const { skus } = await list(token, 'category=kitchen&limit=100');

      expect(skus).toEqual(
        rows
          .filter(([, state]) => state === 'READY')
          .map(([row]) => row.sku)
          .sort(),
      );
      expect(skus).not.toContain('STALE-NAME');
    });
  });

  describe('by price, currency, category and search', () => {
    let token: string;

    beforeAll(async () => {
      const account = await register('mixed');
      const other = await register('mixed-other');

      token = account.token;
      await stock(account.userId, [
        enriched(product('A-MUG', { name: 'Red mug', priceCents: 900 })),
        enriched(
          product('B-MUG', {
            name: 'Blue mug',
            priceCents: 1500,
            currency: 'USD',
          }),
        ),
        enriched(
          product('C-LAMP', {
            name: 'Desk lamp',
            priceCents: 4500,
            category: 'home',
          }),
        ),
        enriched(
          product('D-BOOT', {
            name: 'Hiking boot',
            priceCents: 1500,
            category: 'footwear',
          }),
        ),
        product('E-MUG', { name: 'Mug, not yet enriched', priceCents: 1500 }),
        enriched(
          product('F-FREE', {
            name: 'Free sticker',
            priceCents: 0,
            category: 'other',
          }),
        ),
      ]);
      // Another store's product, matching every filter below.
      await stock(other.userId, [
        enriched(product('A-MUG', { name: 'Red mug', priceCents: 1000 })),
      ]);
    });

    it.each<[string, string[]]>([
      ['priceMin=1500', ['B-MUG', 'C-LAMP', 'D-BOOT', 'E-MUG']],
      ['priceMax=1500', ['A-MUG', 'B-MUG', 'D-BOOT', 'E-MUG', 'F-FREE']],
      ['priceMin=1500&priceMax=1500', ['B-MUG', 'D-BOOT', 'E-MUG']],
      ['priceMin=0&priceMax=0', ['F-FREE']],
      ['currency=usd', ['B-MUG']],
      ['priceMin=1000&currency=EUR', ['C-LAMP', 'D-BOOT', 'E-MUG']],
      ['category=kitchen', ['A-MUG', 'B-MUG']],
      ['category=home&category=footwear', ['C-LAMP', 'D-BOOT']],
      ['category=kitchen&enrichment=PENDING', []],
      ['q=mug', ['A-MUG', 'B-MUG', 'E-MUG']],
      ['q=mug&priceMin=1000', ['B-MUG', 'E-MUG']],
      ['q=mug&enrichment=READY', ['A-MUG', 'B-MUG']],
      ['q=mug&category=kitchen&currency=EUR&priceMax=1000', ['A-MUG']],
      ['q=mug&enrichment=PENDING&priceMin=1500&priceMax=1500', ['E-MUG']],
    ])('answers %s with %j, in sku order, counted', async (query, skus) => {
      const found = await list(token, `${query}&limit=100`);

      expect(found).toEqual({
        skus,
        statuses: expect.any(Object),
        total: skus.length,
        nextCursor: null,
      });
    });

    it('pages the matches, counting all of them on every page', async () => {
      const query = 'priceMin=1000&limit=2';
      const first = await list(token, query);
      const second = await list(
        token,
        `${query}&cursor=${encodeURIComponent(first.nextCursor!)}`,
      );

      expect(first).toMatchObject({ skus: ['B-MUG', 'C-LAMP'], total: 4 });
      expect(second).toMatchObject({
        skus: ['D-BOOT', 'E-MUG'],
        total: 4,
        nextCursor: null,
      });
    });

    // A cursor is a sku: under other filters it goes on from the same place.
    it('goes on from the same sku when the filters change between pages', async () => {
      const first = await list(token, 'limit=1');
      const next = await list(
        token,
        `category=kitchen&cursor=${encodeURIComponent(first.nextCursor!)}`,
      );

      expect(first.skus).toEqual(['A-MUG']);
      expect(next).toMatchObject({ skus: ['B-MUG'], total: 2 });
    });

    it.each([
      'priceMin=2000&priceMax=1000',
      'priceMin=-1',
      'priceMax=9.99',
      'priceMin=',
      'currency=EURO',
      'enrichment=DONE',
      'enrichment=',
      'category=gadgets',
      'category=',
      'image=READY',
    ])('refuses %s', async (query) => {
      const { status, body } = await request(server)
        .get(`/products?${query}`)
        .set('Authorization', `Bearer ${token}`);

      expect(status).toBe(400);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });
});
