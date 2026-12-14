import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { CLAUDE_MODEL_IDS } from '../enrichment/claude-models.js';

const duration = z
  .string()
  .regex(/^\d+(ms|s|m|h|d)$/, 'expected a duration such as 15m, 24h or 30d');

// The names Express's proxy-addr gives its subnets.
const PROXY_SUBNETS = new Set(['loopback', 'linklocal', 'uniquelocal']);

// Checked here rather than left to Express, which refuses an entry it cannot
// read only when the API starts — with an error that does not name the setting.
const isProxy = (entry: string) => {
  if (PROXY_SUBNETS.has(entry)) {
    return true;
  }

  const [address, bits, ...rest] = entry.split('/');

  if (rest.length > 0 || !ipaddr.isValid(address)) {
    return false;
  }

  const widest = ipaddr.parse(address).kind() === 'ipv4' ? 32 : 128;

  return bits === undefined || (/^\d+$/.test(bits) && Number(bits) <= widest);
};

// A setting `.env.example` leaves blank: blank reads as unset. For text; a
// value read as something else, a URL or a number, goes through blankAsUnset.
const optionalText = () =>
  z
    .string()
    .trim()
    .optional()
    .transform((value) => value || undefined);

// Blank reads as unset, before `schema` reads the value: `z.coerce.number()`
// would read a blank as 0, and `z.url()` refuse it.
const blankAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim() === '' ? undefined : value,
    schema,
  );

// Express's own forms: a hop count, or the proxies' addresses and subnets.
// `true` is refused: it trusts every hop, so a client that writes its own
// X-Forwarded-For chooses the address it is limited by. `false` and blank are
// what an operator writes to mean none. They read as `false`, not as unset:
// ConfigService answers an unset value from process.env, whose raw "false"
// Express would take for a proxy's address and refuse.
const trustProxy = z
  .string()
  .trim()
  .refine((raw) => raw.toLowerCase() !== 'true', {
    message: 'name a hop count or the proxy addresses, not true',
  })
  .transform((raw, context) => {
    if (raw === '' || raw.toLowerCase() === 'false') {
      return false as const;
    }

    if (/^\d+$/.test(raw)) {
      return Number(raw);
    }

    const proxies = raw
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const unreadable = proxies.find((entry) => !isProxy(entry));

    if (unreadable !== undefined) {
      context.addIssue({
        code: 'custom',
        message: `${unreadable} is not an address, an address/bits subnet, or loopback, linklocal or uniquelocal`,
      });

      return z.NEVER;
    }

    return proxies;
  });

export const sharedEnvSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  // Connections this process may hold. Every process holds its own, so the
  // API's and each worker's together must stay under Postgres's
  // max_connections (100 by default). 10 is pg's own default.
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  AWS_REGION: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ENDPOINT: z.url().optional(),
  // Unset, the process serves no metrics: a port is opened only where a
  // deployment asks for one.
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  // Which model answers `ai.enrich` (§6.3d). The fake costs nothing and needs
  // no key. Read by the API too, which builds every handler without running
  // one; the key is the worker's alone.
  LLM_PROVIDER: z.enum(['fake', 'claude']).default('fake'),
  LLM_MODEL: z.enum(CLAUDE_MODEL_IDS).default('claude-sonnet-5-5'),
  // Whether the fake model obeys `[llm:…]` in product names (§6.3d). On only
  // for the tests, like the RELAY_FAULT_ switches: never in production.
  FAKE_LLM_DIRECTIVES: z.stringbool().default(false),
  // Whether `POST /jobs` takes MOCK and CHARGE, the engine's test types
  // (§2). On only for the tests and the load box: no seller needs them, and
  // off they are in neither the API nor /docs.
  TEST_JOB_TYPES: z.stringbool().default(false),
  // Billing (BILLING_SPEC B8). Unset turns it off: no checkout, no portal, no
  // webhook, and every account on the plan its row says, Free without one.
  // A test-mode key, sk_test_…, even on the live server (B1). A live key is
  // refused at boot: with it, Checkout would charge real cards.
  STRIPE_SECRET_KEY: optionalText().refine(
    (key) => key === undefined || /^(sk|rk)_test_/.test(key),
    { message: 'must be a test-mode key, sk_test_… or rk_test_…' },
  ),
  // The Pro price's id, price_…: what Checkout sells, and what makes a
  // subscription Pro. Not secret.
  STRIPE_PRICE_PRO: optionalText(),
});

// Billing is on with the key, and the key is no use without what it sells.
const billingComplete = <T extends { STRIPE_SECRET_KEY?: string }>(
  env: T,
  ctx: z.RefinementCtx,
  needed: (keyof T & string)[],
) => {
  if (env.STRIPE_SECRET_KEY === undefined) {
    return;
  }

  for (const name of needed) {
    if (env[name] === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [name],
        message: 'required when STRIPE_SECRET_KEY is set',
      });
    }
  }
};

export const apiEnvSchema = sharedEnvSchema
  .extend({
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
    JWT_REFRESH_SECRET: z.string().min(32, 'must be at least 32 characters'),
    ACCESS_TOKEN_TTL: duration.default('15m'),
    REFRESH_TOKEN_TTL: duration.default('30d'),
    CORS_ORIGINS: z
      .string()
      .default('')
      .transform((raw) =>
        raw
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      ),
    // Unset, a request's address is its socket's and X-Forwarded-For is ignored.
    TRUST_PROXY: trustProxy.optional(),
    // Off only in the tests, which register hundreds of accounts from one
    // address. Never off in production.
    RATE_LIMITS: z.stringbool().default(true),
    // The operator's switch for every API key at once (§6.3f): off, no key is
    // made and none authenticates. Read at boot, so a restart flips it.
    API_KEYS_ENABLED: z.stringbool().default(true),
    RELAY_FAULT_AFTER_COMMIT: z.stringbool().default(false),
    ARGONID_TIME_COST: z.coerce.number().int().positive().default(2),
    ARGONID_MEMORY_COST: z.coerce.number().int().positive().default(19456),
    // The dashboard page Checkout and the Portal send a seller back to
    // (BILLING_SPEC B4).
    BILLING_RETURN_URL: blankAsUnset(z.url().optional()),
    // The webhook endpoint's signing secret, whsec_…: what admits an event
    // (BILLING_SPEC B4.3).
    STRIPE_WEBHOOK_SECRET: optionalText(),
  })
  .superRefine((env, ctx) =>
    billingComplete(env, ctx, [
      'STRIPE_PRICE_PRO',
      'BILLING_RETURN_URL',
      'STRIPE_WEBHOOK_SECRET',
    ]),
  );

export const workerEnvSchema = sharedEnvSchema
  .extend({
    ANTHROPIC_API_KEY: optionalText(),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
    AI_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
    AI_QUEUE_LIMIT_MAX: z.coerce.number().int().min(1).default(20),
    AI_QUEUE_LIMIT_DURATION_MS: z.coerce
      .number()
      .int()
      .min(100)
      .default(60_000),
    RELAY_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1000).default(60_000),
    RELAY_FAULT_SKIP_ABANDON: z.stringbool().default(false),
    RELAY_FAULT_AFTER_FAN_OUT: z.stringbool().default(false),
    // What the whole server may spend on the model in a UTC day, in dollars
    // (BILLING_SPEC B6): checked before every request, so a test card's Pro
    // plan cannot run up the bill. Unset, nothing is capped, which is right
    // for the fake, whose cost is pretend.
    AI_DAILY_BUDGET_USD: blankAsUnset(z.coerce.number().positive().optional()),
  })
  .refine(
    (env) =>
      env.LLM_PROVIDER !== 'claude' || env.ANTHROPIC_API_KEY !== undefined,
    {
      path: ['ANTHROPIC_API_KEY'],
      message: 'required when LLM_PROVIDER is claude',
    },
  )
  // A real model is real money: no key without a cap on the day (D33).
  .refine(
    (env) =>
      env.LLM_PROVIDER !== 'claude' || env.AI_DAILY_BUDGET_USD !== undefined,
    {
      path: ['AI_DAILY_BUDGET_USD'],
      message: 'required when LLM_PROVIDER is claude',
    },
  )
  .superRefine((env, ctx) => billingComplete(env, ctx, ['STRIPE_PRICE_PRO']));

export type SharedEnv = z.infer<typeof sharedEnvSchema>;
export type WorkerEnv = z.infer<typeof workerEnvSchema>;
export type ApiEnv = z.infer<typeof apiEnvSchema>;
