import { describe, expect, it } from 'vitest';
import { toPage } from '../common/pagination/cursor.js';
import {
  PRICE_CENTS_MAX,
  SKU_MAX_LENGTH,
  exportProductsSchema,
  listProductsSchema,
} from './products.schema.js';

const cursorAfter = (sku: string) =>
  toPage([{ sku }, { sku: 'next' }], 1, (product) => ({ sku: product.sku }))
    .nextCursor;

describe('listProductsSchema', () => {
  // JSON writes each control character as six, and an import accepts a sku
  // of them: the list must still read back the cursor it issued after one.
  it('reads back its cursor after the longest sku of the widest characters', () => {
    const sku = '\u0001'.repeat(SKU_MAX_LENGTH);

    expect(listProductsSchema.parse({ cursor: cursorAfter(sku) })).toEqual({
      limit: 20,
      cursor: { sku },
    });
  });

  it('refuses a cursor carrying a NUL character, which Postgres cannot compare', () => {
    expect(
      listProductsSchema.safeParse({ cursor: cursorAfter('A\u0000') }).success,
    ).toBe(false);
  });

  describe('the filters', () => {
    const parsed = (query: Record<string, string | string[]>) =>
      listProductsSchema.safeParse(query);

    it('reads prices as whole cents, from 0 to the highest an import stores', () => {
      expect(
        parsed({ priceMin: '0', priceMax: String(PRICE_CENTS_MAX) }).data,
      ).toMatchObject({ priceMin: 0, priceMax: PRICE_CENTS_MAX });
      expect(parsed({ priceMin: '1999', priceMax: '1999' }).success).toBe(true);
    });

    it.each([
      '',
      ' ',
      '-1',
      '19.99',
      '1e3',
      '0x10',
      String(PRICE_CENTS_MAX + 1),
    ])('refuses %j as a price', (price) => {
      expect(parsed({ priceMin: price }).success).toBe(false);
      expect(parsed({ priceMax: price }).success).toBe(false);
    });

    it('refuses a lowest price above the highest, naming priceMin', () => {
      const result = parsed({ priceMin: '2000', priceMax: '1999' });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['priceMin']);
    });

    it('takes a currency in any case, as the import stores it', () => {
      expect(parsed({ currency: 'eur' }).data).toMatchObject({
        currency: 'EUR',
      });
      expect(parsed({ currency: 'EURO' }).success).toBe(false);
      expect(parsed({ currency: '' }).success).toBe(false);
    });

    it('takes a status or a category given once, or repeated, as a list without repeats', () => {
      expect(parsed({ enrichment: 'READY' }).data).toMatchObject({
        enrichment: ['READY'],
      });
      expect(
        parsed({ enrichment: ['READY', 'FAILED', 'READY'] }).data,
      ).toMatchObject({ enrichment: ['READY', 'FAILED'] });
      expect(parsed({ category: ['kitchen', 'home'] }).data).toMatchObject({
        category: ['kitchen', 'home'],
      });
    });

    it.each<[string, string | string[]]>([
      ['enrichment', 'DONE'],
      ['enrichment', 'ready'],
      ['enrichment', ''],
      ['enrichment', 'READY,FAILED'],
      ['enrichment', ['READY', '']],
      ['category', 'gadgets'],
      ['category', ''],
      ['category', 'Kitchen'],
    ])('refuses %s=%j', (name, value) => {
      expect(parsed({ [name]: value }).success).toBe(false);
    });
  });
});

describe('exportProductsSchema', () => {
  it("takes the list's filters, read as the list reads them", () => {
    expect(
      exportProductsSchema.parse({
        q: ' mug ',
        priceMin: '100',
        priceMax: '5000',
        currency: 'eur',
        enrichment: 'READY',
        category: ['kitchen', 'home'],
      }),
    ).toEqual({
      q: 'mug',
      priceMin: 100,
      priceMax: 5000,
      currency: 'EUR',
      enrichment: ['READY'],
      category: ['kitchen', 'home'],
    });
  });

  // The whole match comes back, so a page size or a position means nothing.
  it.each([{ limit: '20' }, { cursor: 'abc' }, { sort: 'sku' }])(
    'refuses %j',
    (query) => {
      expect(exportProductsSchema.safeParse(query).success).toBe(false);
    },
  );

  it('refuses a lowest price above the highest, naming priceMin', () => {
    const result = exportProductsSchema.safeParse({
      priceMin: '200',
      priceMax: '100',
    });

    expect(result.error?.issues).toMatchObject([{ path: ['priceMin'] }]);
  });
});
