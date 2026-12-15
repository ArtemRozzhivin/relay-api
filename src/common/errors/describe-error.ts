/**
 * Anything a `catch` received, as text for a log line: an `Error`'s message,
 * or the value itself when something other than an `Error` was thrown.
 *
 * An `AggregateError` with no message of its own — what Node throws when it
 * has tried every address of a host and none answered — is described by the
 * errors it holds, each once.
 */
export const describeError = (error: unknown): string => {
  if (error instanceof AggregateError && !error.message) {
    return [...new Set(error.errors.map(describeError))].join('; ');
  }

  if (!(error instanceof Error)) {
    return String(error);
  }

  // A wrapped error's own words were written for someone else, a job's owner
  // say; the log keeps what was underneath them too.
  return error.cause === undefined
    ? error.message
    : `${error.message} (${describeError(error.cause)})`;
};
