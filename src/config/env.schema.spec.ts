import { ConfigModule, ConfigService } from '@nestjs/config';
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
        imports: [
          ConfigModule.forRoot({
            ignoreEnvFile: true,
            cache: true,
            validationSchema: apiEnvSchema,
          }),
        ],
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
