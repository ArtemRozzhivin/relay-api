import { z } from 'zod';
import { cursorParam, limitParam } from '../common/pagination/cursor.js';
import { storableText } from '../common/validation/storable-text.js';
import { ProductCategory } from '../generated/prisma/enums.js';
import type { ProductState } from './product-state.js';

/** The longest sku a product can have, wherever a sku comes in. */
export const SKU_MAX_LENGTH = 100;

/** The longest search a catalog takes: a sku's length, or a few words. */
export const PRODUCT_SEARCH_MAX_LENGTH = 100;

/**
 * The highest price a product can have, in cents: 9 999 999.99, the most an
 * import reads (`import-csv.row.ts`).
 */
export const PRICE_CENTS_MAX = 999_999_999;

const PRODUCT_STATES = [
  'PENDING',
  'READY',
  'FAILED',
] as const satisfies readonly ProductState[];

// Checked as text rather than with z.coerce, which reads an empty value as 0.
// Documented as the integer it stands for: that is what a client sends.
const centsParam = (description: string) =>
  z
    .string()
    .refine((value) => /^\d{1,9}$/.test(value), {
      error: 'expected whole cents, such as 1999',
    })
    .meta({
      type: 'integer',
      minimum: 0,
      maximum: PRICE_CENTS_MAX,
      description,
    })
    .transform(Number);

// More than one value is the parameter repeated (?enrichment=READY&enrichment=FAILED),
// as OpenAPI reads an array in a query by default. Express hands over a
// parameter given once as a string, and one given twice as an array.
const oneOrMany = <Value extends string>(
  values: z.ZodType<Value>,
  description: string,
) =>
  z
    .union([values, z.array(values).min(1)])
    .transform((chosen): Value[] => [
      ...new Set(Array.isArray(chosen) ? chosen : [chosen]),
    ])
    .meta({ description });

// What both the list and the export take, so "export what I'm looking at"
// matches the list's rows exactly.
const filters = {
  // Found anywhere in the sku or the name, in any case. Trimmed, so a stray
  // space typed after a word doesn't hide every match.
  q: storableText().trim().min(1).max(PRODUCT_SEARCH_MAX_LENGTH).optional(),
  // Compared as stored, whatever the product's currency: a catalog that
  // mixes currencies is narrowed with `currency` first.
  priceMin: centsParam(
    'Products priced at this many cents or more, in their own currency',
  ).optional(),
  priceMax: centsParam(
    'Products priced at this many cents or less, in their own currency',
  ).optional(),
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/, 'expected a three-letter currency code')
    .transform((code) => code.toUpperCase())
    .meta({ description: 'Products priced in this ISO 4217 currency' })
    .optional(),
  enrichment: oneOrMany(
    z.enum(PRODUCT_STATES),
    'Products whose enrichment the list reports in one of these states: `PENDING` includes one made from text or a photo the product has since replaced. Repeat it to give more than one',
  ).optional(),
  category: oneOrMany(
    z.enum(ProductCategory),
    'Products enriched, for what they have now, into one of these categories. Repeat it to give more than one',
  ).optional(),
};

const withPricesInOrder = <
  Schema extends z.ZodType<{ priceMin?: number; priceMax?: number }>,
>(
  schema: Schema,
) =>
  schema.refine(
    ({ priceMin, priceMax }) =>
      priceMin === undefined || priceMax === undefined || priceMin <= priceMax,
    { error: 'must not be more than priceMax', path: ['priceMin'] },
  );

export const listProductsSchema = withPricesInOrder(
  z
    .object({
      ...filters,
      limit: limitParam,
      // The last product a page held. Its sku alone is a position: it is unique
      // within an account, and means the same whatever the filters, so a
      // cursor taken under one set of filters goes on from that sku under
      // another.
      cursor: cursorParam(
        z.object({ sku: storableText().min(1).max(SKU_MAX_LENGTH) }),
        SKU_MAX_LENGTH,
      ).optional(),
    })
    .strict(),
);

export type ListProductsQuery = z.infer<typeof listProductsSchema>;

/** The whole match, so neither a page size nor a cursor. */
export const exportProductsSchema = withPricesInOrder(
  z.object(filters).strict(),
);

/** What narrows a catalog, for the list and the export alike. */
export type ProductFilters = z.infer<typeof exportProductsSchema>;
