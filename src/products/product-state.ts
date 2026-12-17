import type { Conclusion } from '../generated/prisma/enums.js';
import { hashEnrichmentInput } from '../enrichment/enrichment-input.js';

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

/**
 * The photo ai.enrich is shown of a product (PK): its image, once its sizes
 * are made for the URL it has now, or `null`.
 */
export const enrichmentPhoto = (product: Parameters<typeof imageState>[0]) =>
  imageState(product) === 'READY' ? product.imageUrl : null;

/**
 * What ai.enrich concluded from the product's current name, description and
 * photo (§6.3d), or `PENDING`: never concluded, or concluded from text or a
 * photo the product has since replaced.
 */
export const enrichmentState = (
  product: {
    name: string;
    description: string | null;
    enrichmentStatus: Conclusion | null;
    enrichmentInputHash: string | null;
  } & Parameters<typeof imageState>[0],
): ProductState =>
  product.enrichmentInputHash ===
  hashEnrichmentInput({
    name: product.name,
    description: product.description,
    photo: enrichmentPhoto(product),
  })
    ? concluded(product.enrichmentStatus)
    : 'PENDING';

/**
 * Whether ai.enrich has an answer for the product's current name, description
 * and photo. A `FAILED` one has not: asking again is how its owner gets
 * another answer.
 */
export const isEnrichedForCurrentText = (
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
