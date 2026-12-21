export type ErrorKind =
  | 'VALIDATION'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNPROCESSABLE'
  | 'LIMIT_REACHED'
  | 'UNAVAILABLE'
  | 'INTERNAL';

export abstract class AppError extends Error {
  abstract readonly kind: ErrorKind;
  abstract readonly code: string;

  /** @param options `cause`: what went wrong underneath, for the log only. */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class InvalidCredentialsError extends AppError {
  readonly kind = 'UNAUTHENTICATED' as const;
  readonly code = 'INVALID_CREDENTIALS';

  constructor() {
    super('Invalid credentials');
  }
}

export class InvalidRefreshTokenError extends AppError {
  readonly kind = 'UNAUTHENTICATED' as const;
  readonly code = 'INVALID_REFRESH_TOKEN';

  constructor() {
    super('Invalid refresh token');
  }
}

// 403, not 401: the session is valid, and what failed is the proof a password
// change asks for on top of it. A client reads 401 as an expired session, and
// would refresh or sign out rather than say the password was wrong.
export class WrongPasswordError extends AppError {
  readonly kind = 'FORBIDDEN' as const;
  readonly code = 'WRONG_PASSWORD';

  constructor() {
    super('The current password does not match');
  }
}

export class EmailAlreadyRegisteredError extends AppError {
  readonly kind = 'CONFLICT' as const;
  readonly code = 'EMAIL_ALREADY_REGISTERED';

  constructor() {
    super('Email already registered');
  }
}

export class JobNotFoundError extends AppError {
  readonly kind = 'NOT_FOUND' as const;
  readonly code = 'JOB_NOT_FOUND';

  constructor() {
    super('Job not found');
  }
}

export class IdempotencyKeyRequiredError extends AppError {
  readonly kind = 'VALIDATION' as const;
  readonly code = 'IDEMPOTENCY_KEY_REQUIRED';

  constructor() {
    super('The Idempotency-Key header is required');
  }
}

export class IdempotencyKeyReservedError extends AppError {
  readonly kind = 'VALIDATION' as const;
  readonly code = 'IDEMPOTENCY_KEY_RESERVED';

  constructor(prefix: string) {
    super(
      `An Idempotency-Key may not begin with "${prefix}", which the keys of a pipeline's own jobs use`,
    );
  }
}

// 422, not 409: the request is well-formed and nothing is in the way of it —
// it is unprocessable as what it claims to be, a retry, because the body
// differs from the one the key was first used with (D28).
export class IdempotencyKeyReusedError extends AppError {
  readonly kind = 'UNPROCESSABLE' as const;
  readonly code = 'IDEMPOTENCY_KEY_REUSED';

  constructor() {
    super(
      'This Idempotency-Key was already used with a different request body',
    );
  }
}

export class ErrorReportNotFoundError extends AppError {
  readonly kind = 'NOT_FOUND' as const;
  readonly code = 'ERROR_REPORT_NOT_FOUND';

  constructor() {
    super(
      'This job has no error report: it has not finished, every row was valid, or the report has expired',
    );
  }
}

export class PipelineNotFoundError extends AppError {
  readonly kind = 'NOT_FOUND' as const;
  readonly code = 'PIPELINE_NOT_FOUND';

  constructor() {
    super('Pipeline not found');
  }
}

export class ApiKeysDisabledError extends AppError {
  readonly kind = 'FORBIDDEN' as const;
  readonly code = 'API_KEYS_DISABLED';

  constructor() {
    super('API keys are turned off on this server');
  }
}

export class ApiKeyNotAllowedError extends AppError {
  readonly kind = 'FORBIDDEN' as const;
  readonly code = 'API_KEY_NOT_ALLOWED';

  constructor() {
    super('An API key cannot be used here; sign in instead');
  }
}

export class ApiKeyScopeMissingError extends AppError {
  readonly kind = 'FORBIDDEN' as const;
  readonly code = 'API_KEY_SCOPE_MISSING';

  constructor(scope: string) {
    super(`This API key does not have the ${scope} scope`);
  }
}

/**
 * One key a downgrade switched off, past the plan's limit (BILLING_SPEC B5).
 * Not {@link ApiKeysDisabledError}, which is every key, turned off by the
 * operator. The code keeps its name: it is the API's contract.
 */
export class ApiKeySwitchedOffError extends AppError {
  readonly kind = 'FORBIDDEN' as const;
  readonly code = 'API_KEY_DISABLED';

  constructor() {
    super(
      "This API key was switched off when the account's plan changed to one that allows fewer keys; upgrading switches it back on",
    );
  }
}

export class ApiKeyNotFoundError extends AppError {
  readonly kind = 'NOT_FOUND' as const;
  readonly code = 'API_KEY_NOT_FOUND';

  constructor() {
    super('API key not found');
  }
}

// 422 like a reused key: the body is well-formed, but what it names is not
// there. One answer for "not yours" and "not uploaded", so a probe for another
// tenant's key learns nothing from the difference.
export class UploadNotFoundError extends AppError {
  readonly kind = 'UNPROCESSABLE' as const;
  readonly code = 'UPLOAD_NOT_FOUND';

  constructor() {
    super('No upload of yours exists at this key');
  }
}

export class TerminalJobError extends AppError {
  readonly kind = 'VALIDATION' as const;
  readonly code = 'JOB_TERMINAL_FAILURE';

  /**
   * @param reason the handler's own name for this failure, stored on the dead
   * letter beside the engine's `TERMINAL_FAILURE`, so a client can tell one
   * terminal failure from another without reading the message.
   */
  constructor(
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}

/**
 * A handler's failure that another attempt might not repeat — a host that
 * timed out, say — with a message written for the job's owner. A plain `Error`
 * is retried the same way, but its message is never shown: it may be Prisma's,
 * S3's or a socket's, and name what the owner should not see.
 */
export class RetryableJobError extends AppError {
  // Never answered over HTTP; were it thrown there, a 500 is what it would be.
  readonly kind = 'INTERNAL' as const;
  readonly code = 'JOB_ATTEMPT_FAILED';
}

export class JobNotDeadLetteredError extends AppError {
  readonly kind = 'CONFLICT' as const;
  readonly code = 'JOB_NOT_DEAD_LETTERED';

  constructor() {
    super('Only a dead-lettered job can be re-driven');
  }
}

export class JobAlreadyFinishedError extends AppError {
  readonly kind = 'CONFLICT' as const;
  readonly code = 'JOB_ALREADY_FINISHED';

  constructor() {
    super('Only an unfinished job can be cancelled');
  }
}

// A conflict with the job's role, not its state: a pipeline is finished by its
// one summary job, and nothing would ever write a second.
export class JobNotCancellableError extends AppError {
  readonly kind = 'CONFLICT' as const;
  readonly code = 'JOB_NOT_CANCELLABLE';

  constructor() {
    super(
      "A pipeline's summary job finishes the pipeline; it cannot be cancelled",
    );
  }
}

// 429, as a rate limit is: nothing is wrong with the request, and the same one
// succeeds later. But no Retry-After — the place frees when one of the
// account's jobs finishes, and only the jobs know when that is.
export class TooManyUnfinishedJobsError extends AppError {
  readonly kind = 'LIMIT_REACHED' as const;
  readonly code = 'TOO_MANY_UNFINISHED_JOBS';

  /**
   * @param typeName the job type as a seller reads it, `CSV import` say: the
   * dashboard shows this message as it is (#35).
   * @param max how many of the type the account can have unfinished.
   */
  constructor(typeName: string, max: number) {
    // "Try again", not "send this one": the same refusal answers a submit and
    // a re-drive, and the dashboard's Retry buttons send nothing new.
    super(
      `At most ${max} ${typeName} jobs can be unfinished at once; try again when one of them finishes`,
    );
  }
}

// 429 like a cap on jobs, and for the same reason no Retry-After: the place
// frees when the running pipeline finishes.
export class TooManyRunningPipelinesError extends AppError {
  readonly kind = 'LIMIT_REACHED' as const;
  readonly code = 'TOO_MANY_RUNNING_PIPELINES';

  constructor() {
    super('One pipeline can run at a time; start the next when it finishes');
  }
}

export class TooManyApiKeysError extends AppError {
  readonly kind = 'LIMIT_REACHED' as const;
  readonly code = 'TOO_MANY_API_KEYS';

  /** @param planName the plan as a seller reads it, `Free` or `Pro`. */
  constructor(max: number, planName: string) {
    super(
      max === 1
        ? `The ${planName} plan allows one API key; revoke it to make another`
        : `The ${planName} plan allows ${max} API keys; revoke one to make another`,
    );
  }
}

export class TooManyUploadsError extends AppError {
  readonly kind = 'LIMIT_REACHED' as const;
  readonly code = 'TOO_MANY_UPLOADS';

  constructor(perDay: number) {
    super(`At most ${perDay} uploads can be started in 24 hours`);
  }
}

// 503: the server could take the request, but this deployment has billing
// turned off (BILLING_SPEC B7). Not a client error: the same request works on
// a server with Stripe set up.
export class BillingDisabledError extends AppError {
  readonly kind = 'UNAVAILABLE' as const;
  readonly code = 'BILLING_DISABLED';

  constructor() {
    super('Billing is turned off on this server');
  }
}

// 400: what admits a webhook is Stripe's signature over its bytes (BILLING_SPEC
// B4.3). Missing, wrong, or older than five minutes — a replay — are one
// answer: which of them is for the server's log, not the caller.
export class WebhookSignatureInvalidError extends AppError {
  readonly kind = 'VALIDATION' as const;
  readonly code = 'WEBHOOK_SIGNATURE_INVALID';

  constructor() {
    super("The request's Stripe-Signature does not match its body");
  }
}

export class AlreadySubscribedError extends AppError {
  readonly kind = 'CONFLICT' as const;
  readonly code = 'ALREADY_SUBSCRIBED';

  constructor(
    message = 'The account is already on Pro; manage it from the billing portal',
  ) {
    super(message);
  }
}

export class NoSubscriptionError extends AppError {
  readonly kind = 'CONFLICT' as const;
  readonly code = 'NO_SUBSCRIPTION';

  constructor(
    message = 'The account has never subscribed, so there is nothing to manage',
  ) {
    super(message);
  }
}
