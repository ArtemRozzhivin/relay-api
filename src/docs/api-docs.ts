import type { INestApplication } from '@nestjs/common';
import {
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
} from '@nestjs/swagger';
import { z } from 'zod';
import { failed } from './openapi-schemas.js';
import { PLAN_LIMITS, type PlanLimits } from '../billing/plans.js';

type Schema = NonNullable<
  NonNullable<OpenAPIObject['components']>['schemas']
>[string];

// From the limits the code holds them to, so the page cannot drift from them.
// A space between thousands, as the error messages write them.
const limitRow = (what: string, limit: keyof PlanLimits) =>
  `| ${what} | ${[PLAN_LIMITS.FREE, PLAN_LIMITS.PRO]
    .map((plan) => plan[limit].toLocaleString('en-US').replaceAll(',', ' '))
    .join(' | ')} |`;

const DESCRIPTION = `
Relay runs a seller's catalog work in the background: CSV imports, product images, AI
categories, tags, attributes and SEO copy, and pipelines that chain them. A request is accepted at once and the work
runs after it — poll \`GET /jobs/{id}\` or \`GET /pipelines/{id}\` for how it goes.

## Signing in

Every route but registering, logging in and refreshing a session takes
\`Authorization: Bearer <token>\`, with one of:

- **A session**: the \`accessToken\` \`POST /auth/login\` returns. It lasts 15 minutes; renew it with
  \`POST /auth/refresh\`. For a person.
- **An API key**: \`relay_…\`, made with \`POST /api-keys\` while signed in. It lasts until revoked,
  and its secret is shown once, when it is made. For a seller's own system. An account holds as
  many keys switched on as its plan allows (below). A \`read\` key makes the \`GET\` requests of
  jobs, pipelines and products; a \`write\` key the \`POST\`s of jobs, pipelines and uploads. A key
  is never accepted by \`/auth\`, \`/api-keys\` or \`/billing\`. A downgrade switches off the keys
  past the plan's limit, newest first: they answer \`403 API_KEY_DISABLED\` until an upgrade
  switches them back on.

## Plans

An account is on Free until it subscribes to Pro through \`POST /billing/checkout\`. \`GET /billing\`
shows the plan, its limits and what the account has used.

| | Free | Pro |
| --- | --- | --- |
${limitRow('Products in the store', 'products')}
${limitRow('Products sent to the AI in a month (UTC)', 'aiProductsPerMonth')}
${limitRow('API keys switched on', 'apiKeys')}

An AI batch the month's allowance cannot hold is refused whole: its products fail with why, and
the allowance is not touched. So are they when the server's AI budget for the day is spent.

## Every request that starts work takes an \`Idempotency-Key\`

\`POST /jobs\` and \`POST /pipelines\` require the header. Send the same key again — after a timeout,
say — and you get the job the first request made, with \`replayed: true\`, never a second one. The
same key with a different body is \`422 IDEMPOTENCY_KEY_REUSED\`. A key may not begin with
\`pipeline:\`.

## Answers

A success is \`{ success: true, data, requestId }\`; a failure is
\`{ success: false, error: { code, message, details? }, requestId }\`, \`error.code\` saying which.
\`details\` comes with \`400 VALIDATION_FAILED\`, one message for each thing wrong. Quote the
\`requestId\` — also in the \`X-Request-Id\` header — when asking about a request. Send an
\`X-Request-Id\` of your own, up to 128 letters, digits and \`_.:-\`, and it is used instead.

Too many requests is \`429\` with a \`Retry-After\` in seconds. Too much unfinished work is \`429\`
too, without one: an account holds at most 3 imports, 50 image batches and 10 AI batches queued
or running, and runs one pipeline at a time. A place frees when one of them finishes; a
pipeline's own batches take none. A store holds at most its plan's products: an import reports a
row for a new one past that as invalid, with why, and imports the rest.

Lists are paged by cursor: pass the \`nextCursor\` a page returns as \`?cursor=\`, until it is
\`null\`. Jobs and pipelines come newest first, products by \`sku\`, and dead letters in the
order they died, oldest first; \`GET /jobs/dead-letters/counts\` counts them by error code without
paging. The whole catalog also comes as one CSV file from \`GET /products/export\`, under the
list's filters, and imports back as it is.
`.trim();

/**
 * Serves the API's reference at `/docs`, and the OpenAPI document it is drawn
 * from at `/docs/openapi.json` (§6.5). Built from the schemas the routes
 * validate with and answer by, so it describes the requests they take and
 * the answers they give.
 */
export const setUpApiDocs = (app: INestApplication) => {
  const config = new DocumentBuilder()
    .setTitle('Relay API')
    .setDescription(DESCRIPTION)
    .setVersion('1')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'A session: the accessToken POST /auth/login returns',
      },
      'session',
    )
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'relay_…',
        description: 'An API key, made with POST /api-keys',
      },
      'apiKey',
    )
    .build();

  const document = withErrorResponses(
    SwaggerModule.createDocument(app, config),
  );

  SwaggerModule.setup('docs', app, document, {
    jsonDocumentUrl: 'docs/openapi.json',
    customSiteTitle: 'Relay API',
  });
};

// Every route can fail, and every failure has one shape: documented once, as
// each operation's default response, rather than per route and status.
const withErrorResponses = (document: OpenAPIObject) => {
  const { $schema: _dialect, ...errorEnvelope } = z.toJSONSchema(failed, {
    target: 'openapi-3.0',
  });

  document.components = {
    ...document.components,
    schemas: {
      ...document.components?.schemas,
      ErrorEnvelope: errorEnvelope as Schema,
    },
  };

  for (const path of Object.values(document.paths)) {
    for (const operation of [
      path.get,
      path.post,
      path.put,
      path.patch,
      path.delete,
    ]) {
      if (operation) {
        operation.responses = {
          ...operation.responses,
          default: {
            description: 'A failure; `error.code` says which',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorEnvelope' },
              },
            },
          },
        };
      }
    }
  }

  return document;
};
