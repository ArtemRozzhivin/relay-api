import Anthropic from '@anthropic-ai/sdk';
import { CLAUDE_MODELS, type ClaudeModel } from './claude-models.js';
import { MAX_PHOTO_TOKENS } from './enrichment-photo.js';
import {
  ENRICHMENT_INSTRUCTIONS,
  REPLY_SCHEMA,
  enrichmentMessage,
} from './enrichment-prompt.js';
import {
  LlmRateLimitError,
  LlmTimeoutError,
  LlmUnavailableError,
  type LlmProvider,
  type LlmReply,
  type LlmRequest,
  type ModelPrice,
} from './llm-provider.js';

// A reply about 20 products takes seconds. One not in after a minute is
// stuck, and the attempt is better failed and retried than left holding its
// worker.
const REQUEST_TIMEOUT_MS = 60_000;

// Room for the model's thinking and twenty answers. Only what is generated is
// paid for; a reply cut short fails its check and gets the corrective request.
const MAX_TOKENS = 16_000;

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

// A 429 that says when to come back pauses the queue for that long (§6.3d).
// One that does not — a spent monthly limit — is no wait the queue can sit
// out, so it fails the attempt like any other error.
const retryAfterMs = (error: unknown) => {
  if (!(error instanceof Anthropic.RateLimitError)) {
    return undefined;
  }

  const header = error.headers.get('retry-after')?.trim();
  const seconds = header ? Number(header) : Number.NaN;

  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
};

// The answers that are Anthropic's side, told to the job's owner. A 400, a
// 404 or a 422 says Relay's request was wrong, Relay's bug, so it stays in the
// worker's log only, as every other unexpected error does.
const unavailable = (error: unknown) => {
  if (error instanceof Anthropic.APIConnectionError) {
    return new LlmUnavailableError('Relay could not reach its API', {
      cause: error,
    });
  }

  if (error instanceof Anthropic.RateLimitError) {
    return new LlmUnavailableError(
      "Relay's usage limit with it is reached (429)",
      { cause: error },
    );
  }

  if (
    error instanceof Anthropic.AuthenticationError ||
    error instanceof Anthropic.PermissionDeniedError
  ) {
    return new LlmUnavailableError(
      `its API refused Relay's key (${error.status})`,
      { cause: error },
    );
  }

  if (error instanceof Anthropic.InternalServerError) {
    return new LlmUnavailableError(`its API answered ${error.status}`, {
      cause: error,
    });
  }

  return undefined;
};

export interface ClaudeLlmOptions {
  /**
   * Required by the worker's configuration. Unset only in the API, which
   * registers the handler but never runs it.
   */
  apiKey?: string;
  model: ClaudeModel;
  /** Replaces the network, for the tests. */
  fetch?: typeof fetch;
  /** How long a request may wait for its reply; shorter for the tests. */
  timeoutMs?: number;
}

// The most a request about `sent` could cost: every byte of text sent read as
// a token, since a token is at least one byte, which more than covers the few
// tokens the API adds around them; each photo at the most its size can cost;
// and every token the reply was allowed.
const worstCaseOf = (sent: string[], photos: number) => ({
  tokensIn:
    sent.reduce((bytes, text) => bytes + Buffer.byteLength(text), 0) +
    photos * MAX_PHOTO_TOKENS,
  tokensOut: MAX_TOKENS,
});

// Each photo after the list, under its sku, as the instructions say.
const photosOf = ({ products }: LlmRequest) =>
  products.flatMap(({ sku, photo }): Anthropic.Beta.BetaContentBlockParam[] =>
    photo === undefined
      ? []
      : [
          { type: 'text', text: `The photo of ${sku}:` },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: photo.mediaType,
              data: photo.data,
            },
          },
        ],
  );

/**
 * Asks a Claude model for each product's category, tags, attributes and copy
 * (§6.3d). The
 * reply's shape is constrained by a JSON schema, and the text comes back as it
 * was sent: the caller checks it, as it checks every provider's.
 *
 * @throws LlmRateLimitError on a 429 with a `Retry-After`.
 * @throws LlmTimeoutError when no reply came in time, with the most the
 * request could have cost.
 * @throws LlmUnavailableError when the API is down, unreachable, refuses the
 * key, or answers 429 with no `Retry-After` (a spent limit). Anything else it
 * answers is thrown as the SDK's error: a request it calls wrong is Relay's.
 */
export class ClaudeLlmProvider implements LlmProvider {
  readonly price: ModelPrice;

  private readonly client: Anthropic;

  private readonly model: ClaudeModel;

  private readonly timeoutMs: number;

  constructor({
    apiKey,
    model,
    fetch,
    timeoutMs = REQUEST_TIMEOUT_MS,
  }: ClaudeLlmOptions) {
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.price = CLAUDE_MODELS[model].price;
    // No retries of its own: a 429 must reach the queue, which pauses every
    // worker for it, and any other failure is the job's attempt to retry,
    // with the job's backoff.
    this.client = new Anthropic({
      apiKey,
      maxRetries: 0,
      timeout: timeoutMs,
      ...(fetch === undefined ? {} : { fetch }),
    });
  }

  async enrich(request: LlmRequest): Promise<LlmReply> {
    const listed = enrichmentMessage(request);
    const photos = photosOf(request);
    const content: string | Anthropic.Beta.BetaContentBlockParam[] =
      photos.length === 0
        ? listed
        : [{ type: 'text', text: listed }, ...photos];
    let message: Anthropic.Beta.BetaMessage;

    try {
      message = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: MAX_TOKENS,
        system: ENRICHMENT_INSTRUCTIONS,
        messages: [{ role: 'user', content }],
        output_config: {
          // Reading facts out of a short text, and writing a few sentences
          // from them, needs little thought; K.9 measures whether more pays.
          effort: 'low',
          format: { type: 'json_schema', schema: REPLY_SCHEMA },
        },
        // A model that declines is retried on another where the API offers
        // one, rather than failing the batch's products outright.
        ...(CLAUDE_MODELS[this.model].fallbacks
          ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const }
          : {}),
      });
    } catch (error) {
      if (error instanceof Anthropic.APIConnectionTimeoutError) {
        throw new LlmTimeoutError(
          worstCaseOf(
            [ENRICHMENT_INSTRUCTIONS, listed, JSON.stringify(REPLY_SCHEMA)],
            request.products.filter(({ photo }) => photo).length,
          ),
          this.timeoutMs,
        );
      }

      const waitMs = retryAfterMs(error);

      if (waitMs !== undefined) {
        throw new LlmRateLimitError(waitMs);
      }

      throw unavailable(error) ?? error;
    }

    const text = message.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('');

    return {
      text,
      tokensIn: message.usage.input_tokens,
      tokensOut: message.usage.output_tokens,
      ...(message.stop_reason === 'refusal'
        ? { declined: message.stop_details?.category ?? 'no reason given' }
        : {}),
    };
  }
}
