import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { parse } from 'csv-parse/sync';
import { describe, expect, it } from 'vitest';
import type { Product } from '../generated/prisma/client.js';
import { hashEnrichmentInput } from '../enrichment/enrichment-input.js';
import { csvRowSchema } from '../jobs/handlers/import-csv/import-csv.row.js';
import {
  EXPORT_COLUMNS,
  exportCsv,
  exportFileName,
  exportRow,
  exportRows,
} from './product-export.js';
import { enrichmentSourceOf } from './product-state.js';
import { PRICE_CENTS_MAX } from './products.schema.js';

const photo = 'https://cdn.example/mug.jpg';

const product = (columns: Partial<Product> = {}): Product => ({
  id: '00000000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
  sku: 'MUG-1',
  name: 'Mug',
  description: 'A mug',
  priceCents: 5900,
  currency: 'EUR',
  imageUrl: null,
  imageStatus: null,
  imageSourceUrl: null,
  imageError: null,
  enrichmentStatus: null,
  enrichmentInputHash: null,
  enrichmentError: null,
  category: null,
  tags: [],
  brand: null,
  color: null,
  material: null,
  size: null,
  gender: null,
  ageGroup: null,
  seoTitle: null,
  seoDescription: null,
  generatedDescription: null,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  ...columns,
});

// An answer made from what the product has now, every field filled.
const answered = (columns: Partial<Product> = {}) => {
  const base = product(columns);

  return {
    ...base,
    enrichmentStatus: 'READY',
    enrichmentInputHash: hashEnrichmentInput(enrichmentSourceOf(base)),
    category: 'kitchen',
    tags: ['mug', 'ceramic', 'gift'],
    brand: 'Acme',
    color: 'red',
    material: 'ceramic',
    size: '350 ml',
    gender: 'unisex',
    ageGroup: 'adult',
    seoTitle: 'Red ceramic mug',
    seoDescription: 'A red ceramic mug that holds 350 ml',
    generatedDescription: 'A sturdy red mug.',
  } satisfies Product;
};

const AI_COLUMNS = [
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
] as const;

describe('exportRow', () => {
  it("writes a READY product's every column", () => {
    expect(exportRow(answered())).toEqual({
      sku: 'MUG-1',
      name: 'Mug',
      price: '59.00',
      currency: 'EUR',
      description: 'A mug',
      imageUrl: '',
      enrichmentStatus: 'READY',
      category: 'kitchen',
      tags: 'mug, ceramic, gift',
      brand: 'Acme',
      color: 'red',
      material: 'ceramic',
      size: '350 ml',
      gender: 'unisex',
      ageGroup: 'adult',
      seoTitle: 'Red ceramic mug',
      seoDescription: 'A red ceramic mug that holds 350 ml',
      generatedDescription: 'A sturdy red mug.',
      imageStatus: '',
    });
  });

  it('writes no answer about text the product has since replaced', () => {
    const row = exportRow({ ...answered(), name: 'Mug, renamed' });

    expect(row.enrichmentStatus).toBe('PENDING');

    for (const column of AI_COLUMNS) {
      expect(row[column], column).toBe('');
    }
  });

  it('writes no answer for a product whose enrichment failed', () => {
    const base = product();
    const row = exportRow({
      ...base,
      enrichmentStatus: 'FAILED',
      enrichmentError: 'The reply left this product out',
      enrichmentInputHash: hashEnrichmentInput(enrichmentSourceOf(base)),
    });

    expect(row.enrichmentStatus).toBe('FAILED');

    for (const column of AI_COLUMNS) {
      expect(row[column], column).toBe('');
    }
  });

  it('leaves an answer the model left out empty', () => {
    const row = exportRow({ ...answered(), brand: null, tags: [] });

    expect(row).toMatchObject({ brand: '', tags: '', color: 'red' });
  });

  it.each<[string, Partial<Product>, string]>([
    ['no image link', {}, ''],
    ['an image not made yet', { imageUrl: photo }, 'PENDING'],
    [
      'an image made for the link it had before',
      {
        imageUrl: photo,
        imageSourceUrl: 'https://cdn.example/old.jpg',
        imageStatus: 'READY',
      },
      'PENDING',
    ],
    [
      'an image made',
      { imageUrl: photo, imageSourceUrl: photo, imageStatus: 'READY' },
      'READY',
    ],
    [
      'an image that failed',
      { imageUrl: photo, imageSourceUrl: photo, imageStatus: 'FAILED' },
      'FAILED',
    ],
  ])('writes the image status of a product with %s', (_, columns, status) => {
    const row = exportRow(product(columns));

    expect(row.imageStatus).toBe(status);
    expect(row.imageUrl).toBe(columns.imageUrl ?? '');
  });

  // The price goes back through the import, which must read the same cents.
  it.each([
    [0, '0.00'],
    [5, '0.05'],
    [50, '0.50'],
    [1999, '19.99'],
    [5900, '59.00'],
    [PRICE_CENTS_MAX, '9999999.99'],
  ])('writes %i cents as %s, which the import reads back', (cents, price) => {
    const row = exportRow(product({ priceCents: cents }));

    expect(row.price).toBe(price);
    expect(csvRowSchema.parse(row)).toMatchObject({ priceCents: cents });
  });
});

describe('exportRows', () => {
  // So a failure to read is still an error answer, not a cut-off file.
  it('reads the first batch before it returns', async () => {
    const failing = (async function* () {
      yield await Promise.reject<Product[]>(new Error('the database is down'));
    })();

    await expect(exportRows(failing)).rejects.toThrow('the database is down');
  });

  it('gives every batch, in order', async () => {
    const rows = await exportRows(
      (async function* () {
        yield [product({ sku: 'A' }), product({ sku: 'B' })];
        yield [product({ sku: 'C' })];
      })(),
    );
    const skus: string[] = [];

    for await (const row of rows) {
      skus.push(row.sku);
    }

    expect(skus).toEqual(['A', 'B', 'C']);
  });
});

describe('exportCsv', () => {
  const fileOf = async (products: Product[]) => {
    const csv = exportCsv();
    const bytes = buffer(csv);

    await pipeline(Readable.from(products.map(exportRow)), csv);

    return (await bytes).toString('utf8');
  };

  it('starts with a byte order mark and the header, in the documented order', async () => {
    const file = await fileOf([]);

    expect(file).toBe(`﻿${EXPORT_COLUMNS.join(',')}\n`);
    expect(EXPORT_COLUMNS.slice(0, 6)).toEqual([
      'sku',
      'name',
      'price',
      'currency',
      'description',
      'imageUrl',
    ]);
  });

  it('quotes a cell holding a comma, a quote or a line break', async () => {
    const description =
      'Holds 350 ml, "dishwasher safe"\nLine two\r\nLine three';
    const file = await fileOf([product({ description })]);

    expect(file).toContain(
      '"Holds 350 ml, ""dishwasher safe""\nLine two\r\nLine three"',
    );

    const [row] = parse(file, { bom: true, columns: true }) as Record<
      string,
      string
    >[];

    expect(row!.description).toBe(description);
  });

  it('writes a cell a spreadsheet would run as a formula with a quote before it', async () => {
    const file = await fileOf([
      product({ sku: '=HYPERLINK("x")', name: '-5% off', description: '@me' }),
    ]);
    const [row] = parse(file, { bom: true, columns: true }) as Record<
      string,
      string
    >[];

    expect(row).toMatchObject({
      sku: `'=HYPERLINK("x")`,
      name: "'-5% off",
      description: "'@me",
    });
  });
});

describe('exportFileName', () => {
  it('names the file by the date in UTC', () => {
    expect(exportFileName(new Date('2026-12-21T23:30:00-05:00'))).toBe(
      'products-2026-12-22.csv',
    );
  });
});
