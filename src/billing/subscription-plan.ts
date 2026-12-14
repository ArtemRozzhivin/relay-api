import type { Plan } from '../generated/prisma/enums.js';
import type { StripeSubscription } from './stripe.gateway.js';

// past_due keeps Pro: Stripe is still retrying the card, and a seller whose
// card expired keeps the keys their systems use while it does. Stripe moves
// on to unpaid or canceled when it gives up (BILLING_SPEC B3).
const PRO_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'trialing',
  'past_due',
]);

/** The plan a subscription gives: Pro for the Pro price in a paying status. */
export const planOfSubscription = (
  subscription: StripeSubscription,
  proPriceId: string,
): Plan =>
  PRO_STATUSES.has(subscription.status) &&
  subscription.priceIds.includes(proPriceId)
    ? 'PRO'
    : 'FREE';

/**
 * The subscription that sets the account's plan (BILLING_SPEC B4.4): the
 * newest that makes it Pro, or else the newest of any status.
 *
 * @returns `chosen`, null for a customer with none; and `alsoPro`, any other
 * that makes Pro — a second payment, from two tabs, for the owner to refund.
 */
export const pickSubscription = (
  subscriptions: StripeSubscription[],
  proPriceId: string,
) => {
  // The id breaks a tie, so two made in one second are ranked the same way
  // on every sync.
  const newestFirst = subscriptions.toSorted(
    (a, b) =>
      b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1),
  );
  const pro = newestFirst.filter(
    (s) => planOfSubscription(s, proPriceId) === 'PRO',
  );

  return {
    chosen: pro[0] ?? newestFirst[0] ?? null,
    alsoPro: pro.slice(1),
  };
};
