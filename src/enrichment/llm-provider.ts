export const LLM_PROVIDER = Symbol('LLM_PROVIDER');

/** A product's photo as a model is shown it: its stored `medium` size. */
export interface EnrichmentPhoto {
  mediaType: 'image/webp';
  /** The file, base64-encoded. */
  data: string;
}

/** What a product is enriched from. */
export interface EnrichmentInput {
  sku: string;
  name: string;
  description: string | null;
  /**
   * Absent when the product has no image ready, when its file could not be
   * read, or on a corrective request after a refusal (§6.3d).
   */
  photo?: EnrichmentPhoto;
}

export interface LlmRequest {
  products: EnrichmentInput[];
  /**
   * What was wrong with the previous reply. Set only on the one corrective
   * request a batch gets (§6.3d).
   */
  correction?: string;
}

export interface LlmReply {
  /** Meant to be JSON, and trusted for nothing until it has been checked. */
  text: string;
  tokensIn: number;
  tokensOut: number;
  /**
   * Set when the model declined to answer, to the reason the provider gave.
   * A refusal is paid for like an answer, and answers no product.
   */
  declined?: string;
}

/** What a model charges, in US dollars per million tokens each way. */
export interface ModelPrice {
  inputUsdPerMillionTokens: number;
  outputUsdPerMillionTokens: number;
}

const TOKENS_PER_PRICE_UNIT = 1_000_000;

/** What a reply cost at `price`, in US dollars. */
export const estimateCostUsd = (
  price: ModelPrice,
  { tokensIn, tokensOut }: Pick<LlmReply, 'tokensIn' | 'tokensOut'>,
) =>
  (tokensIn * price.inputUsdPerMillionTokens +
    tokensOut * price.outputUsdPerMillionTokens) /
  TOKENS_PER_PRICE_UNIT;

/**
 * A language model asked for each product's category, tags, attributes and
 * copy (§6.3d). It
 * returns the model's text as it came: checking it is the caller's job, so
 * every provider is held to the same rules.
 *
 * @throws LlmRateLimitError when the provider is busy and says for how long.
 * Anything else it throws — the provider down, say — fails the attempt, and
 * the job is retried until its attempts are spent.
 */
export interface LlmProvider {
  /** What the model charges, which each job's estimated cost uses. */
  readonly price: ModelPrice;

  enrich(request: LlmRequest): Promise<LlmReply>;
}

/**
 * The provider gave up waiting for a reply. The request may still have been
 * answered, and billed, after the wait ended: {@link worstCase} is the most
 * it could have cost, which the caller records so the day's budget counts it
 * (BILLING_SPEC B6). Fails the attempt like any other error.
 */
export class LlmTimeoutError extends Error {
  constructor(
    readonly worstCase: Pick<LlmReply, 'tokensIn' | 'tokensOut'>,
    timeoutMs: number,
  ) {
    super(`The AI model gave no reply within ${timeoutMs} ms`);
    this.name = 'LlmTimeoutError';
  }
}

/**
 * The provider could not answer, through no fault of the request: its API is
 * down or overloaded, unreachable, refused Relay's key, or holds Relay's usage
 * limit as spent. The message is written for the job's owner, and names no
 * more than a status; what the API said is the {@link Error.cause}, for the
 * worker's log. Fails the attempt, and the job's retries are what wait.
 */
export class LlmUnavailableError extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(`The AI model is unavailable: ${reason}`, options);
    this.name = 'LlmUnavailableError';
  }
}

/**
 * The provider refused a request for now: a 429. Not the job's failure; the
 * queue waits {@link retryAfterMs} and the job runs again (§6.3d).
 */
export class LlmRateLimitError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`The language model is busy; retry after ${retryAfterMs} ms`);
    this.name = 'LlmRateLimitError';
  }
}
