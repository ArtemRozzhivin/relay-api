import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import Stripe from 'stripe';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ApiEnv } from '../config/env.schema.js';
import {
  BillingDisabledError,
  WebhookSignatureInvalidError,
} from '../common/errors/app-error.js';
import {
  BILLING_QUEUE,
  billingJobOptions,
  type BillingMessage,
} from './billing-queue.js';

// The events that can change a plan (BILLING_SPEC B4.3). Stripe's endpoint is
// set to send only these; anything else is answered and forgotten.
const PLAN_EVENTS: ReadonlySet<string> = new Set([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
]);

// The one field the sync needs, on a Checkout Session and a subscription
// alike: an id, or the customer itself when expanded.
const customerOf = (event: Stripe.Event) => {
  const { customer } = event.data.object as { customer?: unknown };

  if (typeof customer === 'string') {
    return customer;
  }

  return typeof customer === 'object' &&
    customer !== null &&
    'id' in customer &&
    typeof customer.id === 'string'
    ? customer.id
    : null;
};

/** What the webhook did with a delivery. */
export type WebhookOutcome = 'queued' | 'already-processed' | 'ignored';

/** Takes Stripe's events in, in the API (BILLING_SPEC B4.3). */
@Injectable()
export class BillingWebhookService {
  private readonly logger = new Logger(BillingWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<ApiEnv, true>,
    @InjectQueue(BILLING_QUEUE) private readonly queue: Queue<BillingMessage>,
  ) {}

  /**
   * Verifies a delivery, stores the event once, and queues its sync while it
   * is unprocessed. Answering only once it is queued makes Stripe deliver
   * again after any failure before that; the stored row then makes the
   * second delivery queue the same entry, not a second one.
   *
   * @param rawBody the request's bytes, as Stripe signed them.
   * @param signature the `Stripe-Signature` header.
   * @throws {BillingDisabledError} on a server without Stripe.
   * @throws {WebhookSignatureInvalidError} for a missing or wrong signature,
   * or one older than Stripe's five-minute tolerance; nothing is stored.
   */
  async receive(
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ): Promise<WebhookOutcome> {
    const secret = this.config.get('STRIPE_SECRET_KEY', { infer: true })
      ? this.config.get('STRIPE_WEBHOOK_SECRET', { infer: true })
      : undefined;

    if (secret === undefined) {
      throw new BillingDisabledError();
    }

    const event = this.verified(rawBody, signature, secret);

    if (!PLAN_EVENTS.has(event.type)) {
      return 'ignored';
    }

    const customerId = customerOf(event);

    // Never for the Checkout this API opens, which names the customer.
    if (customerId === null) {
      this.logger.warn(
        `Stripe event ${event.id} (${event.type}) names no customer; ignored`,
      );

      return 'ignored';
    }

    await this.prisma.stripeEvent.createMany({
      data: [{ eventId: event.id, type: event.type, customerId }],
      skipDuplicates: true,
    });

    const stored = await this.prisma.stripeEvent.findUniqueOrThrow({
      where: { eventId: event.id },
    });

    if (stored.processedAt !== null) {
      return 'already-processed';
    }

    await this.queue.add(
      event.type,
      { stripeEventId: stored.id },
      billingJobOptions(stored.id),
    );

    return 'queued';
  }

  private verified(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    secret: string,
  ) {
    if (rawBody === undefined || signature === undefined) {
      throw new WebhookSignatureInvalidError();
    }

    try {
      // Stripe's default tolerance: a signature older than five minutes is a
      // replay.
      return Stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch (error) {
      this.logger.warn(
        `Refused a webhook: ${error instanceof Error ? error.message : String(error)}`,
      );

      throw new WebhookSignatureInvalidError();
    }
  }
}
