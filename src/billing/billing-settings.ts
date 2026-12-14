import type { ConfigService } from '@nestjs/config';
import type { ApiEnv, SharedEnv } from '../config/env.schema.js';
import type { StripeGateway } from './stripe.gateway.js';

/** The injection token for {@link BillingSettings}, `null` while billing is off. */
export const BILLING_SETTINGS = Symbol('BILLING_SETTINGS');

/** The injection token for {@link BillingApiSettings}, `null` while billing is off. */
export const BILLING_API_SETTINGS = Symbol('BILLING_API_SETTINGS');

/**
 * Billing as both processes have it (BILLING_SPEC B7, B8). Decided once, as
 * the module starts, so every service asks this one value whether billing is
 * on, rather than reading the configuration its own way.
 */
export interface BillingSettings {
  stripe: StripeGateway;
  /** The Pro price's id: what Checkout sells, and what makes a subscription Pro. */
  proPriceId: string;
}

/** Billing as the API has it: the worker needs neither of these. */
export interface BillingApiSettings extends BillingSettings {
  /** The dashboard page Stripe's Checkout and Portal send a seller back to. */
  returnUrl: string;
  /** What Stripe signs each webhook delivery with. */
  webhookSecret: string;
}

// The env schema requires each setting along with the key (`billingComplete`),
// so a process never starts without one. Checked here anyway, once, so that no
// service has to assert it with a `!` of its own.
const missing = (names: string) =>
  new Error(`${names} required with STRIPE_SECRET_KEY`);

/**
 * Builds {@link BillingSettings} from the configuration and the gateway.
 *
 * @param stripe the gateway, `null` while no key is set.
 * @returns `null` while billing is off.
 */
export const billingSettings = (
  config: ConfigService<SharedEnv, true>,
  stripe: StripeGateway | null,
): BillingSettings | null => {
  if (stripe === null) {
    return null;
  }

  const proPriceId = config.get('STRIPE_PRICE_PRO', { infer: true });

  if (proPriceId === undefined) {
    throw missing('STRIPE_PRICE_PRO is');
  }

  return { stripe, proPriceId };
};

/**
 * Adds the API's settings to {@link BillingSettings}.
 *
 * @returns `null` while billing is off.
 */
export const billingApiSettings = (
  config: ConfigService<ApiEnv, true>,
  billing: BillingSettings | null,
): BillingApiSettings | null => {
  if (billing === null) {
    return null;
  }

  const returnUrl = config.get('BILLING_RETURN_URL', { infer: true });
  const webhookSecret = config.get('STRIPE_WEBHOOK_SECRET', { infer: true });

  if (returnUrl === undefined || webhookSecret === undefined) {
    throw missing('BILLING_RETURN_URL and STRIPE_WEBHOOK_SECRET are');
  }

  return { ...billing, returnUrl, webhookSecret };
};
