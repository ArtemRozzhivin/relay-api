import { describe, expect, it } from 'vitest';
import { hashEnrichmentInput } from '../enrichment/enrichment-input.js';
import { enrichmentState, imageState } from './product-state.js';

describe('imageState', () => {
  const url = 'https://example.com/mug.png';

  it.each([
    [
      'no conclusion yet',
      { imageStatus: null, imageSourceUrl: null },
      'PENDING',
    ],
    [
      'a conclusion about a URL since replaced',
      { imageStatus: 'READY', imageSourceUrl: 'https://example.com/old.png' },
      'PENDING',
    ],
    [
      'made for this URL',
      { imageStatus: 'READY', imageSourceUrl: url },
      'READY',
    ],
    [
      'failed for this URL',
      { imageStatus: 'FAILED', imageSourceUrl: url },
      'FAILED',
    ],
  ] as const)('reads %s as %s', (_label, columns, state) => {
    expect(imageState({ imageUrl: url, ...columns })).toBe(state);
  });

  it('reads a product with no image URL as nothing concluded', () => {
    expect(
      imageState({ imageUrl: null, imageStatus: null, imageSourceUrl: null }),
    ).toBe('PENDING');
  });
});

describe('enrichmentState', () => {
  const text = { name: 'Mug', description: 'Blue' };
  const noImage = { imageUrl: null, imageStatus: null, imageSourceUrl: null };
  const current = hashEnrichmentInput({ ...text, photoUrl: null });

  it.each([
    [
      'no conclusion yet',
      { enrichmentStatus: null, enrichmentInputHash: null },
      'PENDING',
    ],
    [
      'a conclusion about text since replaced',
      {
        enrichmentStatus: 'READY',
        enrichmentInputHash: hashEnrichmentInput({
          ...text,
          name: 'Cup',
          photoUrl: null,
        }),
      },
      'PENDING',
    ],
    [
      'enriched from this text',
      { enrichmentStatus: 'READY', enrichmentInputHash: current },
      'READY',
    ],
    [
      'failed on this text',
      { enrichmentStatus: 'FAILED', enrichmentInputHash: current },
      'FAILED',
    ],
  ] as const)('reads %s as %s', (_label, columns, state) => {
    expect(enrichmentState({ ...text, ...noImage, ...columns })).toBe(state);
  });

  // The photo is part of what a product is enriched from (PK).
  const url = 'https://shop.example/mug.jpg';
  const made = { imageStatus: 'READY', imageSourceUrl: url } as const;
  const from = (photo: string | null) =>
    hashEnrichmentInput({ ...text, photoUrl: photo });

  it.each([
    ['from its photo', { imageUrl: url, ...made }, from(url), 'READY'],
    [
      'before its photo was made',
      { imageUrl: url, ...made },
      from(null),
      'PENDING',
    ],
    [
      'while its photo was still being made',
      { imageUrl: url, imageStatus: null, imageSourceUrl: null },
      from(null),
      'READY',
    ],
    [
      'from a photo since replaced',
      { imageUrl: 'https://shop.example/new.jpg', ...made },
      from(url),
      'PENDING',
    ],
    [
      'from a photo that failed, as text alone',
      { imageUrl: url, imageStatus: 'FAILED', imageSourceUrl: url },
      from(null),
      'READY',
    ],
  ] as const)('reads a product enriched %s', (_label, image, hash, state) => {
    expect(
      enrichmentState({
        ...text,
        ...image,
        enrichmentStatus: 'READY',
        enrichmentInputHash: hash,
      }),
    ).toBe(state);
  });
});
