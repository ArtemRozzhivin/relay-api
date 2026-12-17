import type { Enrichment } from '../../src/enrichment/enrichment-reply.js';

/**
 * A whole answer, as `checkReply` passes one on, for a test that writes an
 * enrichment itself. Its keys are the columns they are stored in, so it can
 * also be spread into a product's row.
 */
export const anEnrichment = (
  overrides: Partial<Enrichment> = {},
): Enrichment => ({
  category: 'home',
  tags: ['lamp'],
  brand: null,
  color: null,
  material: null,
  size: null,
  gender: null,
  ageGroup: null,
  seoTitle: 'Lamp | home',
  seoDescription: 'A lamp for the home.',
  generatedDescription: null,
  ...overrides,
});
