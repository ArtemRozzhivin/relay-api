import { ENRICH_BATCH_MAX } from '../jobs.schema.js';
import { chunked } from '../../common/collections/chunked.js';
import type { PipelineBatch } from '../engine/job-context.js';

/**
 * The `ai.enrich` batches a pipeline's job hands `skus` on in, in their order,
 * so the same skus make the same batches, under the same keys, every attempt.
 */
export const enrichBatches = (skus: string[]) =>
  chunked(skus, ENRICH_BATCH_MAX).map((batch) => ({
    stage: 'enrich' as const,
    type: 'ai.enrich' as const,
    payload: { skus: batch },
  })) satisfies PipelineBatch[];
