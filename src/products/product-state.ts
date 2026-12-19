import type { Conclusion } from '../generated/prisma/enums.js';
import {
  enrichmentInputHashSql,
  hashEnrichmentInput,
  type EnrichmentSource,
} from '../enrichment/enrichment-input.js';
import { Prisma } from '../generated/prisma/client.js';

export type { Conclusion };

/** Where a product stands for its input as it is now. */
export type ProductState = Conclusion | 'PENDING';

const concluded = (status: Conclusion | null): ProductState =>
  status ?? 'PENDING';

/**
 * What image.process concluded about the product's current `imageUrl`
 * (§6.3c), or `PENDING`: never concluded, or concluded about a URL the
 * product has since replaced.
 */
export const imageState = (product: {
  imageUrl: string | null;
  imageStatus: Conclusion | null;
  imageSourceUrl: string | null;
}): ProductState =>
  product.imageUrl !== null && product.imageSourceUrl === product.imageUrl
    ? concluded(product.imageStatus)
    : 'PENDING';

/** A product's image columns, as image.process leaves them. */
export type ImageColumns = Parameters<typeof imageState>[0];

/**
 * The URL of the photo ai.enrich is shown of a product (PK): its image, once
 * its sizes are made for the URL it has now, or `null`.
 */
export const enrichmentPhotoUrl = (product: ImageColumns) =>
  imageState(product) === 'READY' ? product.imageUrl : null;

/**
 * What a product is enriched from as it is now: what an answer is recorded
 * as made from, and what its stored hash is compared with. One function for
 * both, since a product whose two differed would be asked again on every run.
 */
export const enrichmentSourceOf = (
  product: { name: string; description: string | null } & ImageColumns,
): EnrichmentSource => ({
  name: product.name,
  description: product.description,
  photoUrl: enrichmentPhotoUrl(product),
});

/**
 * What ai.enrich concluded from the product's current name, description and
 * photo (§6.3d), or `PENDING`: never concluded, or concluded from text or a
 * photo the product has since replaced.
 */
export const enrichmentState = (
  product: Parameters<typeof enrichmentSourceOf>[0] & {
    enrichmentStatus: Conclusion | null;
    enrichmentInputHash: string | null;
  },
): ProductState =>
  product.enrichmentInputHash ===
  hashEnrichmentInput(enrichmentSourceOf(product))
    ? concluded(product.enrichmentStatus)
    : 'PENDING';

// enrichmentPhotoUrl over a Product row's columns.
const photoUrlSql = Prisma.sql`CASE WHEN "imageUrl" IS NOT NULL AND "imageSourceUrl" = "imageUrl" AND "imageStatus" = 'READY' THEN "imageUrl" END`;

/**
 * `enrichmentState` in SQL, over a `Product` row's columns: `'PENDING'`,
 * `'READY'` or `'FAILED'` as text. For a filter to match what the list
 * reports; the products' integration tests hold the two together. A `CASE`
 * tries its branches in order, so a product never enriched costs no hash.
 */
export const enrichmentStateSql = Prisma.sql`CASE WHEN "enrichmentStatus" IS NULL THEN 'PENDING' WHEN "enrichmentInputHash" = ${enrichmentInputHashSql(
  {
    name: Prisma.sql`"name"`,
    description: Prisma.sql`"description"`,
    photoUrl: photoUrlSql,
  },
)} THEN "enrichmentStatus"::text ELSE 'PENDING' END`;

/**
 * Whether ai.enrich has an answer for the product's current name, description
 * and photo. A `FAILED` one has not: asking again is how its owner gets
 * another answer.
 */
export const isEnrichedForCurrentInput = (
  product: Parameters<typeof enrichmentState>[0],
) => enrichmentState(product) === 'READY';

/**
 * Whether image.process has made the sizes of the product's current
 * `imageUrl`. A `FAILED` one has not: the seller may have fixed the file
 * behind the same URL.
 */
export const hasImageForCurrentUrl = (
  product: Parameters<typeof imageState>[0],
) => imageState(product) === 'READY';
