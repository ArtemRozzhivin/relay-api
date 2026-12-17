import { Inject, Injectable } from '@nestjs/common';
import { JobHandler, JobRateLimitedError } from '../../engine/job-handler.js';
import type { JobContext } from '../../engine/job-context.js';
import { aiEnrichPayloadSchema, type PayloadOf } from '../../jobs.schema.js';
import { ProductsService } from '../../../products/products.service.js';
import {
  LLM_PROVIDER,
  LlmRateLimitError,
  LlmTimeoutError,
  LlmUnavailableError,
  estimateCostUsd,
  type EnrichmentInput,
  type EnrichmentPhoto,
  type LlmProvider,
  type LlmReply,
} from '../../../enrichment/llm-provider.js';
import {
  PHOTO_MEDIA_TYPE,
  PHOTO_SIZE,
} from '../../../enrichment/enrichment-photo.js';
import { StorageService } from '../../../storage/storage.service.js';
import {
  PHOTO_REFUSALS_PER_DAY,
  PhotoRefusalsService,
} from '../../../enrichment/photo-refusals.service.js';
import { productImageKey } from '../../../storage/object-keys.js';
import {
  checkReply,
  type CheckedReply,
  type Enrichment,
} from '../../../enrichment/enrichment-reply.js';
import {
  enrichmentPhotoUrl,
  isEnrichedForCurrentInput,
} from '../../../products/product-state.js';
import { ProductTally } from '../product-tally.js';
import {
  AiAllowanceService,
  type AllowanceAnswer,
} from '../../../billing/ai-allowance.service.js';
import { PLAN_NAMES } from '../../../billing/plans.js';
import { RetryableJobError } from '../../../common/errors/app-error.js';

type Target = Awaited<ReturnType<ProductsService['forEnrichment']>>[number];

const correctionFor = (problems: Map<string, string>) =>
  [...problems].map(([sku, problem]) => `${sku}: ${problem}`).join('\n');

// Why a product was not sent to the model (BILLING_SPEC B6). Recorded as its
// enrichment error, so a seller reads it on the product, and the product is
// asked again the next time it is named.
const BUDGET_SPENT =
  "Relay's AI budget for today is spent; name the product again after 00:00 UTC";

const allowanceUsed = (
  { plan, limit, used, resetsAt }: Extract<AllowanceAnswer, { taken: false }>,
  amount: number,
) =>
  `The ${PLAN_NAMES[plan]} plan's AI allowance is used: ${limit} products a month, ${used} used, this batch needs ${amount}. It resets on ${resetsAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })} (00:00 UTC)`;

@Injectable()
export class AiEnrichJobHandler extends JobHandler<PayloadOf<'ai.enrich'>> {
  readonly type = 'ai.enrich' as const;

  protected readonly payloadSchema = aiEnrichPayloadSchema;

  constructor(
    @Inject(LLM_PROVIDER) private readonly llm: LlmProvider,
    private readonly products: ProductsService,
    private readonly allowance: AiAllowanceService,
    private readonly storage: StorageService,
    private readonly refusals: PhotoRefusalsService,
  ) {
    super();
  }

  protected async execute(
    context: JobContext,
    { skus }: PayloadOf<'ai.enrich'>,
  ) {
    const requested = [...new Set(skus)];
    const found = await this.products.forEnrichment(context.userId, requested);

    // READY for the text and photo it has now: asking again would pay for an answer it
    // already holds, which is what makes a re-run of an unchanged catalog
    // free (A21). A FAILED one is asked again: a model answers differently
    // from one request to the next, and naming the sku again is how its owner
    // asks.
    const todo = found.filter((product) => !isEnrichedForCurrentInput(product));
    const tally = new ProductTally(context.checkpoint, [
      'enriched',
      'failed',
    ] as const);

    let handled = 0;

    const record = async (
      product: Target,
      outcome: { answer: Enrichment } | { problem: string },
    ) => {
      // Recorded only while the product still has the text and image columns
      // it was read with: an import that changed them, or an image made
      // meanwhile, wins.
      if ('answer' in outcome) {
        await tally.conclude(context, product.id, 'enriched', (tx) =>
          this.products.recordEnrichmentReady(
            context.userId,
            product,
            outcome.answer,
            tx,
          ),
        );
      } else {
        await tally.conclude(context, product.id, 'failed', (tx) =>
          this.products.recordEnrichmentFailed(
            context.userId,
            product,
            outcome.problem,
            tx,
          ),
        );
      }

      handled += 1;
      void context.reportProgress({ processed: handled, total: todo.length });
    };

    const foundSkus = new Set(found.map(({ sku }) => sku));

    const summary = () => ({
      requested: requested.length,
      // Across this job's attempts: a 429 on the corrective request runs the
      // job again, and that run skips what the first answer recorded.
      enriched: tally.count('enriched'),
      failed: tally.count('failed'),
      superseded: tally.count('superseded'),
      // Ready before this job got to it — not by any attempt of its own.
      alreadyReady: found.filter(
        (product) =>
          isEnrichedForCurrentInput(product) && !tally.has(product.id),
      ).length,
      notFound: requested.filter((sku) => !foundSkus.has(sku)),
    });

    // The whole batch is refused or none of it: what the model is not asked
    // about fails with the reason, and costs neither the bill nor the
    // account's allowance.
    const refused = await this.refusal(context, todo.length);

    if (refused !== undefined) {
      context.log(`not asking the model: ${refused}`);

      for (const product of todo) {
        await record(product, { problem: refused });
      }

      return summary();
    }

    const first = await this.ask(context, todo);

    // Before the corrective request, not after it: a 429 on that request runs
    // the job again, and the run after it skips what is recorded here.
    for (const product of todo) {
      const answer = first.answers.get(product.sku);

      if (answer) {
        await record(product, { answer });
      }
    }

    const again = todo.filter(({ sku }) => first.problems.has(sku));

    // Asked again before the corrective request: it costs money too, and the
    // first may have spent the day's last of it. Its products were counted
    // against the allowance with the first.
    if (again.length > 0 && (await this.allowance.budgetSpent())) {
      for (const product of again) {
        await record(product, { problem: BUDGET_SPENT });
      }
    } else {
      // Without photos after a refusal: one photo a model declines would
      // otherwise fail every product of the batch a second time.
      const second = await this.ask(
        context,
        again,
        correctionFor(first.problems),
        { photos: !first.declined },
      );

      for (const product of again) {
        const answer = second.answers.get(product.sku);

        await record(
          product,
          answer ? { answer } : { problem: second.problems.get(product.sku)! },
        );
      }
    }

    return summary();
  }

  /**
   * Why the model may not be asked about `amount` products, or `undefined`
   * when it may (B6). The server's budget first: a batch it refuses leaves
   * the account's allowance alone, and gets back what an earlier attempt took
   * if the model never answered it. A batch this job already counted, on an
   * earlier attempt, is not counted again.
   */
  private async refusal(context: JobContext, amount: number) {
    if (amount === 0) {
      return undefined;
    }

    if (await this.allowance.budgetSpent()) {
      await this.allowance.giveBack(context.userId, context.jobId);

      return BUDGET_SPENT;
    }

    const answer = await this.allowance.take(
      context.userId,
      context.jobId,
      amount,
    );

    return answer.taken ? undefined : allowanceUsed(answer, amount);
  }

  /**
   * Asks the model about `products`, and checks its reply (§6.3d). With
   * `correction`, it is the one corrective request a batch gets, saying what
   * was wrong with the reply before. Asks nothing about no products.
   *
   * @throws JobRateLimitedError when the provider is busy, or anything else
   * the provider throws, which fails the attempt. A request that timed out is
   * recorded first, at the most it could have cost.
   */
  private async ask(
    context: JobContext,
    products: Target[],
    correction?: string,
    { photos = true }: { photos?: boolean } = {},
  ): Promise<CheckedReply & { declined: boolean }> {
    if (products.length === 0) {
      return { answers: new Map(), problems: new Map(), declined: false };
    }

    context.log(
      correction === undefined
        ? `asking the model about ${products.length} product(s)`
        : `asking the model again about ${products.length} product(s), saying what was wrong${photos ? '' : ', without photos'}`,
    );

    const showPhotos = photos && (await this.mayShowPhotos(context, products));

    // Only what the model needs: an id or an owner in the request would be
    // sent to the provider for nothing.
    const sent: EnrichmentInput[] = await Promise.all(
      products.map(async (product) => {
        const { sku, name, description } = product;
        const photo = showPhotos
          ? await this.photoOf(context, product)
          : undefined;

        return { sku, name, description, ...(photo && { photo }) };
      }),
    );

    let reply: LlmReply;

    try {
      reply = await this.llm.enrich({
        products: sent,
        ...(correction === undefined ? {} : { correction }),
      });
    } catch (error) {
      // Answered and billed, it may be, after the wait was given up: counted
      // at its worst, the day's budget holds whatever Anthropic charges (B6),
      // and the allowance it took is not given back.
      if (error instanceof LlmTimeoutError) {
        await context.recordModelUsage({
          ...error.worstCase,
          estimatedCostUsd: estimateCostUsd(this.llm.price, error.worstCase),
        });
      }

      // A busy model pauses the queue rather than failing the attempt.
      if (error instanceof LlmRateLimitError) {
        throw new JobRateLimitedError(error.retryAfterMs);
      }

      // An outage or a timeout fails the attempt in words its owner is
      // shown, where any other error is only "Internal error": it may be
      // Relay's own, and name what the owner should not see.
      if (error instanceof LlmUnavailableError) {
        throw new RetryableJobError(error.message, { cause: error.cause });
      }

      if (error instanceof LlmTimeoutError) {
        throw new RetryableJobError(error.message);
      }

      throw error;
    }

    // Before the reply is checked: a reply that fails every check was paid
    // for like any other.
    await context.recordModelUsage({
      tokensIn: reply.tokensIn,
      tokensOut: reply.tokensOut,
      estimatedCostUsd: estimateCostUsd(this.llm.price, reply),
    });

    if (reply.declined !== undefined && sent.some(({ photo }) => photo)) {
      await this.refusals.recordRefusal(context.userId);
    }

    return {
      ...checkReply(reply, products),
      declined: reply.declined !== undefined,
    };
  }

  // Asked only when a product has a photo to show. An account whose requests
  // with photos the model declined too often today is asked from its text.
  private async mayShowPhotos(context: JobContext, products: Target[]) {
    if (products.every((product) => enrichmentPhotoUrl(product) === null)) {
      return false;
    }

    if (await this.refusals.photosAllowed(context.userId)) {
      return true;
    }

    context.log(
      `shows no photos: the model declined ${PHOTO_REFUSALS_PER_DAY} of this account's requests with photos today`,
    );

    return false;
  }

  /**
   * The stored size of the product's image, when its sizes are made for the
   * URL it has now; `undefined` when it has none, or the file is gone.
   */
  private async photoOf(
    context: JobContext,
    product: Target,
  ): Promise<EnrichmentPhoto | undefined> {
    const url = enrichmentPhotoUrl(product);

    if (url === null) {
      return undefined;
    }

    const opened = await this.storage.openStream(
      productImageKey(context.userId, product.id, url, PHOTO_SIZE),
    );

    // Deleted since its sizes were made: the product is asked from its text.
    if (typeof opened === 'string') {
      context.log(`no photo of ${product.sku} to show: its file is ${opened}`);

      return undefined;
    }

    const bytes = Buffer.concat(await opened.body.toArray());

    return { mediaType: PHOTO_MEDIA_TYPE, data: bytes.toString('base64') };
  }
}
