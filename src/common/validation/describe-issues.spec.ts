import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { describeIssues } from './describe-issues.js';

const errorOf = (schema: z.ZodType, value: unknown) => {
  const parsed = schema.safeParse(value);

  if (parsed.success) {
    throw new Error('expected the value to be refused');
  }

  return parsed.error;
};

const product = z.object({
  sku: z.string().min(1, 'is empty'),
  price: z.object({ cents: z.number().int('is not whole') }),
});

describe('describeIssues', () => {
  it('names each issue by its path, nested ones joined with dots', () => {
    expect(
      describeIssues(errorOf(product, { sku: '', price: { cents: 1.5 } })),
    ).toBe('sku: is empty; price.cents: is not whole');
  });

  it('gives an issue that names no field by its message alone', () => {
    expect(describeIssues(errorOf(z.string().min(3, 'too short'), 'ab'))).toBe(
      'too short',
    );
  });

  it('names only as many issues as it is asked to, from the first', () => {
    expect(
      describeIssues(errorOf(product, { sku: '', price: { cents: 1.5 } }), 1),
    ).toBe('sku: is empty');
  });
});
