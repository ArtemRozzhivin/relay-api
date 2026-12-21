import { stringify } from 'csv-stringify';
import type { Product } from '../generated/prisma/client.js';
import { IMPORT_COLUMNS } from '../jobs/handlers/import-csv/import-csv.row.js';
import { enrichmentState, imageState } from './product-state.js';

/**
 * An export's columns, in their order (§6.3g). The import's own come first,
 * under the import's names, so the file goes back in as it is; the import
 * skips the rest.
 */
export const EXPORT_COLUMNS = [
  ...IMPORT_COLUMNS,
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
] as const;

type ExportColumn = (typeof EXPORT_COLUMNS)[number];

/** Between a product's tags in their one cell: what most store imports read. */
export const TAG_SEPARATOR = ', ';

// The form the import reads (`import-csv.row.ts`), worked out in whole cents
// so it reads back as exactly the same price: 5900 is 59.00.
const asPrice = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;

/**
 * One product as a row of the export. The enrichment's columns are filled
 * only where the list reports it `READY`: an answer about text or a photo the
 * product has since replaced is not about this product any more.
 */
export const exportRow = (product: Product): Record<ExportColumn, string> => {
  const enrichment = enrichmentState(product);
  const ready = enrichment === 'READY';
  const answer = (value: string | null) =>
    ready && value !== null ? value : '';

  return {
    sku: product.sku,
    name: product.name,
    price: asPrice(product.priceCents),
    currency: product.currency,
    description: product.description ?? '',
    imageUrl: product.imageUrl ?? '',
    enrichmentStatus: enrichment,
    category: answer(product.category),
    tags: ready ? product.tags.join(TAG_SEPARATOR) : '',
    brand: answer(product.brand),
    color: answer(product.color),
    material: answer(product.material),
    size: answer(product.size),
    gender: answer(product.gender),
    ageGroup: answer(product.ageGroup),
    seoTitle: answer(product.seoTitle),
    seoDescription: answer(product.seoDescription),
    generatedDescription: answer(product.generatedDescription),
    imageStatus: product.imageUrl === null ? '' : imageState(product),
  };
};

/**
 * The rows of an export, from the batches a catalog is read in. The first
 * batch is read before this returns: until the answer's first byte is sent,
 * a failure to read can still be answered as an error.
 */
export const exportRows = async (batches: AsyncGenerator<Product[]>) => {
  const first = await batches.next();

  return (async function* () {
    if (first.done) {
      return;
    }

    yield* first.value.map(exportRow);

    for await (const batch of batches) {
      yield* batch.map(exportRow);
    }
  })();
};

/** Turns an export's rows into the file's bytes, header first. */
export const exportCsv = () =>
  stringify({
    header: true,
    columns: [...EXPORT_COLUMNS],
    // Excel reads a CSV without one as its local code page, which garbles
    // any name outside ASCII.
    bom: true,
    // The seller opens this in a spreadsheet, where a cell such as
    // =HYPERLINK(…) from their own file would run as a formula. The import
    // takes the escape off again (`unescapeFormula`), so the file still goes
    // back in as it is.
    escape_formulas: true,
  });

/** The export's file name, dated in UTC: `products-2026-12-21.csv`. */
export const exportFileName = (now: Date) =>
  `products-${now.toISOString().slice(0, 10)}.csv`;
