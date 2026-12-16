import { describe, expect, it } from 'vitest';
import { assertSameRequest, requestHash } from './request-hash.js';
import { IdempotencyKeyReusedError } from '../../common/errors/app-error.js';
import { submitJobSchema } from '../jobs.schema.js';

const parsed = (body: unknown) => submitJobSchema.parse(body);

describe('requestHash', () => {
  it('ignores the order of keys', () => {
    expect(
      requestHash(
        parsed({
          type: 'CHARGE',
          payload: { amountCents: 100, reference: 'inv-1' },
        }),
      ),
    ).toBe(
      requestHash(
        parsed({
          payload: { reference: 'inv-1', amountCents: 100 },
          type: 'CHARGE',
        }),
      ),
    );
  });

  it('treats a default left out and the same default sent as one request', () => {
    expect(
      requestHash(parsed({ type: 'MOCK', payload: { durationMs: 10 } })),
    ).toBe(
      requestHash(
        parsed({ type: 'MOCK', payload: { durationMs: 10 }, maxAttempts: 5 }),
      ),
    );
  });

  it.each([
    ['a payload value', { payload: { amountCents: 200, reference: 'inv-1' } }],
    ['the retry budget', { maxAttempts: 3 }],
  ])('tells two requests apart by %s', (_label, change) => {
    const original = {
      type: 'CHARGE',
      payload: { amountCents: 100, reference: 'inv-1' },
    };

    expect(requestHash(parsed({ ...original, ...change }))).not.toBe(
      requestHash(parsed(original)),
    );
  });
});

describe('assertSameRequest', () => {
  it('lets a retry of the same body through, to be replayed', () => {
    expect(() => assertSameRequest('abc', 'abc')).not.toThrow();
  });

  it('refuses a different body under the same key', () => {
    expect(() => assertSameRequest('abc', 'def')).toThrow(
      IdempotencyKeyReusedError,
    );
  });

  // A job from before the hash was stored: nothing to compare it with.
  it('lets anything through against a job with no stored hash', () => {
    expect(() => assertSameRequest(null, 'def')).not.toThrow();
  });
});
