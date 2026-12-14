import { describe, expect, it } from 'vitest';
import type { StripeSubscription } from './stripe.gateway.js';
import { pickSubscription, planOfSubscription } from './subscription-plan.js';

const PRO = 'price_pro';

const subscription = (
  id: string,
  overrides: Partial<StripeSubscription> = {},
): StripeSubscription => ({
  id,
  status: 'active',
  priceIds: [PRO],
  createdAt: new Date('2026-12-01T00:00:00Z'),
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  ...overrides,
});

const on = (day: number) => new Date(Date.UTC(2026, 11, day));

describe('planOfSubscription', () => {
  it.each([
    ['active', 'PRO'],
    ['trialing', 'PRO'],
    ['past_due', 'PRO'],
    ['canceled', 'FREE'],
    ['unpaid', 'FREE'],
    ['paused', 'FREE'],
    ['incomplete', 'FREE'],
    ['incomplete_expired', 'FREE'],
    // A status Stripe adds later is not Pro until this code says it is.
    ['some_new_status', 'FREE'],
  ])('reads %s as %s', (status, plan) => {
    expect(planOfSubscription(subscription('sub_1', { status }), PRO)).toBe(
      plan,
    );
  });

  it('reads another price as Free, whatever its status', () => {
    expect(
      planOfSubscription(
        subscription('sub_1', { priceIds: ['price_other'] }),
        PRO,
      ),
    ).toBe('FREE');
  });
});

describe('pickSubscription', () => {
  it('picks nothing for a customer with none', () => {
    expect(pickSubscription([], PRO)).toEqual({ chosen: null, alsoPro: [] });
  });

  it('picks the newest that makes Pro, naming any other that does', () => {
    const older = subscription('sub_old', { createdAt: on(1) });
    const newer = subscription('sub_new', { createdAt: on(2) });
    const ended = subscription('sub_ended', {
      createdAt: on(3),
      status: 'canceled',
    });

    expect(pickSubscription([older, ended, newer], PRO)).toEqual({
      chosen: newer,
      alsoPro: [older],
    });
  });

  it('picks the newest of any status when none makes Pro', () => {
    const first = subscription('sub_a', {
      createdAt: on(1),
      status: 'canceled',
    });
    const last = subscription('sub_b', { createdAt: on(2), status: 'unpaid' });

    expect(pickSubscription([last, first], PRO).chosen).toBe(last);
  });

  // Stripe's `created` is in seconds: two from one second tie, and the id
  // settles it the same way on every sync.
  it('breaks a tie by id, whatever order Stripe lists them in', () => {
    const a = subscription('sub_a');
    const b = subscription('sub_b');

    expect(pickSubscription([a, b], PRO).chosen).toBe(b);
    expect(pickSubscription([b, a], PRO).chosen).toBe(b);
  });
});
