import type { ZodError } from 'zod';

/**
 * A Zod error as text for a person: each issue as `path: message`, or its
 * message alone when it names no field, joined by "; ". What a model's reply
 * and an import's row are refused with alike.
 *
 * @param limit how many issues to name, from the first.
 */
export const describeIssues = (error: ZodError, limit = Infinity) =>
  error.issues
    .slice(0, limit)
    .map(({ path, message }) =>
      path.length > 0 ? `${path.join('.')}: ${message}` : message,
    )
    .join('; ');
