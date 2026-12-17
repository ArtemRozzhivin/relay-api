import { IMAGE_BATCH_MAX } from '../../jobs.schema.js';
import { enrichBatches } from '../enrich-batches.js';
import { chunked } from '../../../common/collections/chunked.js';
import type { PipelineBatch } from '../../engine/job-context.js';
import {
  hasImageForCurrentUrl,
  isEnrichedForCurrentInput,
} from '../../../products/product-state.js';

/** A batch of the two stages an import fans out into. */
export type ImportBatch = Extract<
  PipelineBatch,
  { type: 'ai.enrich' | 'image.process' }
>;

/** A product as the fan-out reads it. */
export type FanOutProduct = Parameters<typeof isEnrichedForCurrentInput>[0] &
  Parameters<typeof hasImageForCurrentUrl>[0] & { sku: string };

/**
 * Sorts a pipeline's products into its batches as they are read (§6.3e). A
 * product goes to the stages it still needs, by the skips the two handlers
 * make themselves, so no batch is made that would do nothing. One whose image
 * is still to be made goes to an image batch only: that batch hands it on to
 * be enriched once its photo exists (K.8). Keeps skus only, however long the
 * file.
 */
export class FanOutPlan {
  private readonly enrich: string[] = [];
  private readonly images: string[] = [];

  add(product: FanOutProduct) {
    if (product.imageUrl !== null && !hasImageForCurrentUrl(product)) {
      this.images.push(product.sku);
    } else if (!isEnrichedForCurrentInput(product)) {
      this.enrich.push(product.sku);
    }
  }

  /**
   * In the order the products were added, so the same products make the same
   * batches, under the same keys, on every attempt.
   */
  batches(): ImportBatch[] {
    return [
      ...enrichBatches(this.enrich),
      ...chunked(this.images, IMAGE_BATCH_MAX).map((skus) => ({
        stage: 'images' as const,
        type: 'image.process' as const,
        payload: { skus },
      })),
    ];
  }
}
