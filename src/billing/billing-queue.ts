import type { JobsOptions } from 'bullmq';

/** The queue the webhook hands Stripe's events to and the worker syncs from. */
export const BILLING_QUEUE = 'relay-billing';

export interface BillingMessage {
  /** The `StripeEvent` row's id. */
  stripeEventId: string;
}

/**
 * The options of the entry that syncs one stored event (BILLING_SPEC B4.3,
 * B4.4).
 *
 * The row's id is the entry's: a second delivery of the event while the first
 * still waits finds it and adds nothing. Five attempts from 2 s cover a minute
 * of Stripe being unreachable. One that fails all five is removed rather than
 * kept, so a resend from Stripe's dashboard can queue the event again.
 */
export const billingJobOptions = (stripeEventId: string): JobsOptions => ({
  jobId: stripeEventId,
  attempts: 5,
  backoff: { type: 'exponential', delay: 2_000 },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: true,
});
