import {
  IMAGE_SIZES,
  RENDERED_FORMAT,
  type ImageSize,
} from '../images/image-output.js';

/**
 * The stored size of a product's image the model is shown (PK): large enough
 * to see a color, a pattern and a shape, small enough to cost little.
 */
export const PHOTO_SIZE = 'medium' satisfies ImageSize;

const side = IMAGE_SIZES.find(({ name }) => name === PHOTO_SIZE)!.width;

// Claude reads an image as 28-pixel squares, and the size fits inside a
// square of its width: at most 22 × 22 of them.
const CLAUDE_PATCH = 28;

/** The most input tokens one photo can cost, which a timed-out request counts. */
export const MAX_PHOTO_TOKENS = Math.ceil(side / CLAUDE_PATCH) ** 2;

/** The most the photos of `products` can cost, each at its most. */
export const photoTokensOf = (products: readonly { photo?: unknown }[]) =>
  products.filter(({ photo }) => photo !== undefined).length * MAX_PHOTO_TOKENS;

export const PHOTO_MEDIA_TYPE = RENDERED_FORMAT.contentType;
