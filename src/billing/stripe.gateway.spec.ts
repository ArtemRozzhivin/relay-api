import { describe, expect, it } from 'vitest';
import Stripe from 'stripe';
import {
  StripeCustomerMissingError,
  StripeSdkGateway,
} from './stripe.gateway.js';

interface Sent {
  method: string;
  path: string;
  headers: Record<string, unknown>;
  body: URLSearchParams;
}

// Stands in for the network under the real SDK: records each request the SDK
// would send, and answers with `reply`, with `status`. What is tested is what
// Stripe would receive, without an account or a connection.
const recording = (reply: Record<string, unknown>, status = 200) => {
  const sent: Sent[] = [];
  const client = {
    getClientName: () => 'recording',
    makeRequest: async (
      _host: string,
      _port: string,
      path: string,
      method: string,
      headers: Record<string, unknown>,
      requestData: string,
    ) => {
      sent.push({
        method,
        path,
        headers,
        body: new URLSearchParams(requestData),
      });

      return {
        getStatusCode: () => status,
        getHeaders: () => ({ 'request-id': 'req_test' }),
        getRawResponse: () => null,
        toStream: () => {
          throw new Error('not streamed');
        },
        toJSON: async () => reply,
      };
    },
  } as unknown as Stripe.HttpClient;

  return {
    sent,
    gateway: new StripeSdkGateway('sk_test_not_a_real_key', client),
  };
};

describe('the Stripe gateway', () => {
  // The version BILLING_SPEC was written against: a new SDK major moves it,
  // and the spec's fields with it.
  it('speaks the API version the spec was written for', async () => {
    const { sent, gateway } = recording({ id: 'cus_1' });

    await gateway.createCustomer({ userId: 'u-1', email: 'a@example.com' });

    expect(sent[0]!.headers['Stripe-Version']).toBe('2026-11-18.endive');
  });

  it('makes a customer named by the account, idempotently for the account', async () => {
    const { sent, gateway } = recording({ id: 'cus_1' });

    expect(
      await gateway.createCustomer({ userId: 'u-1', email: 'a@example.com' }),
    ).toBe('cus_1');
    expect(sent[0]).toMatchObject({ method: 'POST', path: '/v1/customers' });
    expect(Object.fromEntries(sent[0]!.body)).toEqual({
      email: 'a@example.com',
      'metadata[userId]': 'u-1',
    });
    expect(sent[0]!.headers['Idempotency-Key']).toBe('relay-customer:u-1');
  });

  it('makes a customer that replaces a missing one under a key of its own', async () => {
    const { sent, gateway } = recording({ id: 'cus_2' });

    await gateway.createCustomer({
      userId: 'u-1',
      email: 'a@example.com',
      replacing: 'cus_1',
    });

    expect(sent[0]!.headers['Idempotency-Key']).toBe(
      'relay-customer:u-1:replacing:cus_1',
    );
  });

  // Stripe's answer as the sandbox gave it on 2026-12-14, the same for each.
  const noSuchCustomer = (param = 'customer') => ({
    error: {
      code: 'resource_missing',
      message: "No such customer: 'cus_gone'",
      param,
      type: 'invalid_request_error',
    },
  });

  it.each([
    [
      'Checkout',
      (gateway: StripeSdkGateway) =>
        gateway.createCheckoutSession({
          customerId: 'cus_gone',
          priceId: 'price_pro',
          userId: 'u-1',
          successUrl: 'https://dash.example/s',
          cancelUrl: 'https://dash.example/c',
        }),
    ],
    [
      'the Portal',
      (gateway: StripeSdkGateway) =>
        gateway.createPortalSession({
          customerId: 'cus_gone',
          returnUrl: 'https://dash.example/b',
        }),
    ],
    [
      'the list',
      (gateway: StripeSdkGateway) => gateway.listSubscriptions('cus_gone'),
    ],
  ])(
    'reports a customer Stripe no longer has, from %s',
    async (_name, call) => {
      const { gateway } = recording(noSuchCustomer(), 404);
      const failed = await call(gateway).catch((error: unknown) => error);

      expect(failed).toBeInstanceOf(StripeCustomerMissingError);
      expect(failed).toMatchObject({ customerId: 'cus_gone' });
    },
  );

  it('passes on anything else missing as Stripe reported it', async () => {
    const { gateway } = recording(noSuchCustomer('line_items[0][price]'), 404);
    const failed = await gateway
      .createCheckoutSession({
        customerId: 'cus_1',
        priceId: 'price_gone',
        userId: 'u-1',
        successUrl: 'https://dash.example/s',
        cancelUrl: 'https://dash.example/c',
      })
      .catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(Stripe.errors.StripeInvalidRequestError);
    expect(failed).not.toBeInstanceOf(StripeCustomerMissingError);
  });

  it('opens Checkout for one Pro subscription, as the customer', async () => {
    const { sent, gateway } = recording({
      id: 'cs_1',
      url: 'https://checkout.stripe.com/c/cs_1',
    });

    expect(
      await gateway.createCheckoutSession({
        customerId: 'cus_1',
        priceId: 'price_pro',
        userId: 'u-1',
        successUrl: 'https://dash.example/billing?checkout=success',
        cancelUrl: 'https://dash.example/billing?checkout=cancelled',
      }),
    ).toBe('https://checkout.stripe.com/c/cs_1');
    expect(sent[0]!.path).toBe('/v1/checkout/sessions');
    expect(Object.fromEntries(sent[0]!.body)).toEqual({
      mode: 'subscription',
      customer: 'cus_1',
      'line_items[0][price]': 'price_pro',
      'line_items[0][quantity]': '1',
      client_reference_id: 'u-1',
      success_url: 'https://dash.example/billing?checkout=success',
      cancel_url: 'https://dash.example/billing?checkout=cancelled',
    });
  });

  it('fails rather than send the browser nowhere when Checkout gives no URL', async () => {
    const { gateway } = recording({ id: 'cs_1', url: null });

    await expect(
      gateway.createCheckoutSession({
        customerId: 'cus_1',
        priceId: 'price_pro',
        userId: 'u-1',
        successUrl: 'https://dash.example/s',
        cancelUrl: 'https://dash.example/c',
      }),
    ).rejects.toThrow('Checkout session cs_1 has no URL');
  });

  it('opens the Portal for the customer, returning to the dashboard', async () => {
    const { sent, gateway } = recording({
      id: 'bps_1',
      url: 'https://billing.stripe.com/p/bps_1',
    });

    expect(
      await gateway.createPortalSession({
        customerId: 'cus_1',
        returnUrl: 'https://dash.example/billing?portal=closed',
      }),
    ).toBe('https://billing.stripe.com/p/bps_1');
    expect(sent[0]!.path).toBe('/v1/billing_portal/sessions');
    expect(Object.fromEntries(sent[0]!.body)).toEqual({
      customer: 'cus_1',
      return_url: 'https://dash.example/billing?portal=closed',
    });
  });

  it("lists every subscription of the customer's, ended ones too, as the sync reads them", async () => {
    const at = (iso: string) => Date.parse(iso) / 1000;
    const item = (price: string, end: string) => ({
      price: { id: price },
      current_period_end: at(end),
    });
    const { sent, gateway } = recording({
      object: 'list',
      has_more: false,
      url: '/v1/subscriptions',
      data: [
        {
          id: 'sub_1',
          status: 'past_due',
          created: at('2026-11-01T10:00:00Z'),
          cancel_at_period_end: false,
          cancel_at: null,
          items: {
            data: [
              item('price_pro', '2027-01-01T10:00:00Z'),
              item('price_extra', '2027-01-03T10:00:00Z'),
            ],
          },
        },
        {
          id: 'sub_2',
          status: 'active',
          created: at('2026-12-01T10:00:00Z'),
          cancel_at_period_end: false,
          // How the Portal may record a cancellation: a date, not the flag.
          cancel_at: at('2027-01-01T10:00:00Z'),
          items: { data: [] },
        },
      ],
    });

    expect(await gateway.listSubscriptions('cus_1')).toEqual([
      {
        id: 'sub_1',
        status: 'past_due',
        priceIds: ['price_pro', 'price_extra'],
        createdAt: new Date('2026-11-01T10:00:00Z'),
        currentPeriodEnd: new Date('2027-01-03T10:00:00Z'),
        cancelAtPeriodEnd: false,
      },
      {
        id: 'sub_2',
        status: 'active',
        priceIds: [],
        createdAt: new Date('2026-12-01T10:00:00Z'),
        currentPeriodEnd: null,
        cancelAtPeriodEnd: true,
      },
    ]);

    const [path, query] = sent[0]!.path.split('?');

    expect(sent[0]!.method).toBe('GET');
    expect(path).toBe('/v1/subscriptions');
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
      customer: 'cus_1',
      status: 'all',
      limit: '100',
    });
  });
});
