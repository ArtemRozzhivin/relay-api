import { createHash } from 'node:crypto';
import { IdempotencyKeyReusedError } from '../../common/errors/app-error.js';

// Key order is not part of a JSON object's meaning, so it must not be part of
// its fingerprint: a client that rebuilds the same body from a map whose
// iteration order changed is retrying, not asking for a different job. Array
// order is meaning, so it stays.
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          canonical((value as Record<string, unknown>)[key]),
        ]),
    );
  }

  return value;
};

/**
 * Fingerprints a request body, so a retry under the same `Idempotency-Key` can
 * be told apart from a different request that reused the key (D28).
 *
 * @param input the body as the edge parsed it — defaults applied, so leaving a
 * field to its default and sending the default are the same request.
 * @returns the hex SHA-256 of the body's canonical JSON.
 */
export const requestHash = (input: object) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(input)))
    .digest('hex');

/**
 * Tells a request that lost the insert under its `Idempotency-Key` whether it
 * was a retry of the one that won, to be answered as a replay, or a different
 * request that reused the key (D28).
 *
 * Compared after losing the insert, never checked before it: the unique index
 * already decided which request was first (A1), so this only has to say
 * whether the loser was a retry of it.
 *
 * @param stored the winner's hash. `null` is a job from before the hash was
 * stored, which can only be replayed.
 * @throws IdempotencyKeyReusedError (422) when the bodies differ.
 */
export const assertSameRequest = (stored: string | null, hash: string) => {
  if (stored !== null && stored !== hash) {
    throw new IdempotencyKeyReusedError();
  }
};
