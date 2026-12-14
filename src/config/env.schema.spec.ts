import { ConfigService } from '@nestjs/config';
import { validatedConfig } from './validated-config.js';
import { Test } from '@nestjs/testing';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { apiEnvSchema, type ApiEnv, workerEnvSchema } from './env.schema.js';

const valid = {
  DATABASE_URL: 'postgresql://relay:relay@localhost:5432/relay?schema=public',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
  AWS_REGION: 'eu-central-1',
  S3_BUCKET: 'a-bucket',
};

describe('apiEnvSchema', () => {
  it('applies defaults for optional variables', () => {
    const env = apiEnvSchema.parse(valid);
    expect(env.PORT).toBe(3000);
    expect(env.NODE_ENV).toBe('development');
    expect(env.ACCESS_TOKEN_TTL).toBe('15m');
  });

  it('coerces numeric variables from their string form', () => {
    const env = apiEnvSchema.parse({ ...valid, PORT: '8080' });
    expect(env.PORT).toBe(8080);
  });

  it('ignores unrelated process variables', () => {
    const env = apiEnvSchema.parse({
      ...valid,
      PATH: '/usr/bin',
      HOME: '/root',
    });
    expect(env).not.toHaveProperty('PATH');
  });

  it('splits CORS_ORIGINS into a trimmed list', () => {
    const env = apiEnvSchema.parse({
      ...valid,
      CORS_ORIGINS: 'http://localhost:3000, https://relay.example ',
    });
    expect(env.CORS_ORIGINS).toEqual([
      'http://localhost:3000',
      'https://relay.example',
    ]);
  });

  it('rejects a missing DATABASE_URL', () => {
    const { DATABASE_URL: _omitted, ...withoutUrl } = valid;
    const result = apiEnvSchema.safeParse(withoutUrl);
    expect(result.success).toBe(false);
  });

  it('rejects a database URL with the wrong protocol', () => {
    const result = apiEnvSchema.safeParse({
      ...valid,
      DATABASE_URL: 'mysql://localhost:3306/relay',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a JWT secret shorter than 32 characters', () => {
    const result = apiEnvSchema.safeParse({
      ...valid,
      JWT_ACCESS_SECRET: 'short',
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain(
      'at least 32 characters',
    );
  });

  it('limits requests unless told not to', () => {
    expect(apiEnvSchema.parse(valid).RATE_LIMITS).toBe(true);
    expect(
      apiEnvSchema.parse({ ...valid, RATE_LIMITS: 'false' }).RATE_LIMITS,
    ).toBe(false);
  });

  it('reads TRUST_PROXY as a hop count or a list of proxies', () => {
    expect(apiEnvSchema.parse(valid).TRUST_PROXY).toBeUndefined();
    expect(apiEnvSchema.parse({ ...valid, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(
      1,
    );
    expect(
      apiEnvSchema.parse({ ...valid, TRUST_PROXY: 'loopback, 10.0.0.0/8 ' })
        .TRUST_PROXY,
    ).toEqual(['loopback', '10.0.0.0/8']);
  });

  it.each(['true', ' TRUE '])('refuses to trust every proxy (%j)', (raw) => {
    const result = apiEnvSchema.safeParse({ ...valid, TRUST_PROXY: raw });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('not true');
  });

  // What configure-app hands Express, read as it reads it: through
  // ConfigService, which answers a value the schema leaves unset from
  // process.env. Express throws on an entry it cannot read.
  const trusted = async (raw: string) => {
    for (const [name, value] of Object.entries({
      ...valid,
      TRUST_PROXY: raw,
    })) {
      vi.stubEnv(name, value);
    }

    try {
      const module = await Test.createTestingModule({
        imports: [validatedConfig(apiEnvSchema, { ignoreEnvFile: true })],
      }).compile();
      const config: ConfigService<ApiEnv, true> = module.get(ConfigService);
      const value = config.get('TRUST_PROXY', { infer: true });

      express().set('trust proxy', value ?? false);

      return value;
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it.each(['false', 'False', ''])(
    'reads TRUST_PROXY=%j as none',
    async (raw) => {
      expect(await trusted(raw)).toBe(false);
    },
  );

  it('accepts every form Express reads', async () => {
    expect(
      await trusted(
        'loopback,linklocal,uniquelocal,10.0.0.1,172.16.0.0/12,::1,fd00::/8',
      ),
    ).toEqual([
      'loopback',
      'linklocal',
      'uniquelocal',
      '10.0.0.1',
      '172.16.0.0/12',
      '::1',
      'fd00::/8',
    ]);
  });

  it.each([
    'caddy',
    '10.0.0.0/33',
    'fd00::/129',
    '10.0.0.0/8/8',
    'loopback,false',
  ])('refuses a proxy Express cannot read, naming it (%j)', (raw) => {
    const result = apiEnvSchema.safeParse({ ...valid, TRUST_PROXY: raw });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['TRUST_PROXY']);
    expect(result.error?.issues[0]?.message).toContain('is not an address');
  });

  // Billing is on with the key, and the key is no use without what it sells
  // and where Stripe sends the seller back (BILLING_SPEC B8).
  describe('billing', () => {
    const billing = {
      STRIPE_SECRET_KEY: 'sk_test_x',
      STRIPE_PRICE_PRO: 'price_x',
      BILLING_RETURN_URL: 'https://dash.example/billing',
      STRIPE_WEBHOOK_SECRET: 'whsec_x',
    };

    it('is off without a key, a blank one included', () => {
      for (const key of [{}, { STRIPE_SECRET_KEY: '  ' }]) {
        expect(
          apiEnvSchema.parse({ ...valid, ...key }).STRIPE_SECRET_KEY,
        ).toBeUndefined();
      }
    });

    it('takes a key with a price and a return URL', () => {
      expect(apiEnvSchema.parse({ ...valid, ...billing })).toMatchObject(
        billing,
      );
    });

    it('refuses a key without the price, the return URL or the webhook secret, naming each', () => {
      const result = apiEnvSchema.safeParse({
        ...valid,
        STRIPE_SECRET_KEY: 'sk_test_x',
      });

      expect(result.error?.issues).toMatchObject([
        {
          path: ['STRIPE_PRICE_PRO'],
          message: 'required when STRIPE_SECRET_KEY is set',
        },
        {
          path: ['BILLING_RETURN_URL'],
          message: 'required when STRIPE_SECRET_KEY is set',
        },
        {
          path: ['STRIPE_WEBHOOK_SECRET'],
          message: 'required when STRIPE_SECRET_KEY is set',
        },
      ]);
    });

    // Billing is sold in test mode (BILLING_SPEC B1): a live key would
    // charge real cards.
    it.each(['sk_live_x', 'rk_live_x', 'pk_test_x'])(
      'refuses a key that is not a test-mode secret (%s)',
      (key) => {
        const result = apiEnvSchema.safeParse({
          ...valid,
          ...billing,
          STRIPE_SECRET_KEY: key,
        });

        expect(result.error?.issues).toMatchObject([
          {
            path: ['STRIPE_SECRET_KEY'],
            message: 'must be a test-mode key, sk_test_… or rk_test_…',
          },
        ]);
      },
    );

    // As `.env.example` leaves them: blank, which is billing off, not a URL
    // that fails to parse.
    it('reads blank billing settings as unset', () => {
      const env = apiEnvSchema.parse({
        ...valid,
        STRIPE_SECRET_KEY: ' ',
        STRIPE_PRICE_PRO: '',
        BILLING_RETURN_URL: ' ',
        STRIPE_WEBHOOK_SECRET: '',
      });

      expect([
        env.STRIPE_SECRET_KEY,
        env.STRIPE_PRICE_PRO,
        env.BILLING_RETURN_URL,
        env.STRIPE_WEBHOOK_SECRET,
      ]).toEqual([undefined, undefined, undefined, undefined]);
    });

    it('refuses a return URL that is not one', () => {
      expect(
        apiEnvSchema.safeParse({
          ...valid,
          ...billing,
          BILLING_RETURN_URL: 'dash/billing',
        }).success,
      ).toBe(false);
    });
  });
});

describe('workerEnvSchema', () => {
  const worker = {
    DATABASE_URL: valid.DATABASE_URL,
    REDIS_URL: valid.REDIS_URL,
    AWS_REGION: valid.AWS_REGION,
    S3_BUCKET: valid.S3_BUCKET,
  };

  it('answers with the fake model unless told otherwise', () => {
    const env = workerEnvSchema.parse(worker);

    expect(env.LLM_PROVIDER).toBe('fake');
    expect(env.LLM_MODEL).toBe('claude-sonnet-5-5');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it.each([
    ['unset', {}],
    ['blank', { ANTHROPIC_API_KEY: '  ' }],
  ])('refuses Claude with the key %s', (_label, key) => {
    const result = workerEnvSchema.safeParse({
      ...worker,
      LLM_PROVIDER: 'claude',
      AI_DAILY_BUDGET_USD: '2',
      ...key,
    });

    expect(result.error?.issues).toMatchObject([
      {
        path: ['ANTHROPIC_API_KEY'],
        message: 'required when LLM_PROVIDER is claude',
      },
    ]);
  });

  it('takes Claude with a key and a daily budget', () => {
    const env = workerEnvSchema.parse({
      ...worker,
      LLM_PROVIDER: 'claude',
      LLM_MODEL: 'claude-haiku-5-5',
      ANTHROPIC_API_KEY: 'sk-test',
      AI_DAILY_BUDGET_USD: '2.50',
    });

    expect(env).toMatchObject({
      LLM_PROVIDER: 'claude',
      LLM_MODEL: 'claude-haiku-5-5',
      ANTHROPIC_API_KEY: 'sk-test',
      AI_DAILY_BUDGET_USD: 2.5,
    });
  });

  // A real model is real money, and the server is open to anyone who signs
  // up (BILLING_SPEC B6).
  it.each([
    ['unset', {}],
    ['blank', { AI_DAILY_BUDGET_USD: ' ' }],
  ])('refuses Claude with the daily budget %s', (_label, budget) => {
    const result = workerEnvSchema.safeParse({
      ...worker,
      LLM_PROVIDER: 'claude',
      ANTHROPIC_API_KEY: 'sk-test',
      ...budget,
    });

    expect(result.error?.issues).toMatchObject([
      {
        path: ['AI_DAILY_BUDGET_USD'],
        message: 'required when LLM_PROVIDER is claude',
      },
    ]);
  });

  it.each(['0', '-1', 'two'])('refuses a daily budget of %s', (budget) => {
    expect(
      workerEnvSchema.safeParse({ ...worker, AI_DAILY_BUDGET_USD: budget })
        .success,
    ).toBe(false);
  });

  // The worker's sync reads a subscription's plan from its price (B3).
  it('refuses a Stripe key without the Pro price', () => {
    expect(
      workerEnvSchema.safeParse({ ...worker, STRIPE_SECRET_KEY: 'sk_test_x' })
        .error?.issues,
    ).toMatchObject([
      {
        path: ['STRIPE_PRICE_PRO'],
        message: 'required when STRIPE_SECRET_KEY is set',
      },
    ]);
  });

  // Read as the worker reads it, through ConfigService. Without
  // skipProcessEnv it answered a blank setting from process.env: a blank
  // budget as '', a budget of nothing refusing every batch, and a blank
  // Stripe key as a key.
  it.each(['AI_DAILY_BUDGET_USD', 'STRIPE_SECRET_KEY'])(
    'reads a blank %s as unset through ConfigService',
    async (name) => {
      for (const [key, value] of Object.entries({ ...worker, [name]: ' ' })) {
        vi.stubEnv(key, value);
      }

      try {
        const module = await Test.createTestingModule({
          imports: [validatedConfig(workerEnvSchema, { ignoreEnvFile: true })],
        }).compile();

        expect(module.get(ConfigService).get(name)).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('caps nothing for the fake unless told to', () => {
    expect(workerEnvSchema.parse(worker).AI_DAILY_BUDGET_USD).toBeUndefined();
  });

  // Its price is unknown, so the cost each job records would be wrong.
  it('refuses a model it has no price for', () => {
    expect(
      workerEnvSchema.safeParse({ ...worker, LLM_MODEL: 'claude-opus-4-1' })
        .success,
    ).toBe(false);
  });
});
