import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  INestApplicationContext,
  NestApplicationOptions,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { IoAdapter } from '@nestjs/platform-socket.io';
import helmet from 'helmet';
import type { ServerOptions } from 'socket.io';
import type { ApiEnv } from './config/env.schema.js';
import { assignRequestId } from './common/logging/request-id.js';
import { HttpMetrics } from './metrics/http-metrics.js';
import { setUpApiDocs } from './docs/api-docs.js';
import { IMAGE_BATCH_MAX } from './jobs/jobs.schema.js';
import { SKU_MAX_LENGTH } from './products/products.schema.js';

// The largest body a route takes is an image.process batch: every sku at its
// longest, and every character sent as a six-byte \u escape — some 30 KB —
// with as much again for the rest of the body. Worked out from the limits it
// follows, so raising one of them raises this too.
const JSON_BODY_LIMIT = IMAGE_BATCH_MAX * SKU_MAX_LENGTH * 6 * 2;

/**
 * The options the API's app is created with, by `main.ts` and the tests alike.
 *
 * `bodyParser: false`: {@link configureApp} adds the one parser the API reads.
 * `rawBody`: that parser keeps each request's bytes beside the parsed body,
 * as `req.rawBody`, since Stripe signs the bytes and JSON parsed and written
 * again is not them (BILLING_SPEC B4.3).
 */
export const APP_OPTIONS = {
  bodyParser: false,
  rawBody: true,
} satisfies NestApplicationOptions;

/**
 * The HTTP edge: the client's address, request metrics, the request id,
 * security headers, the body parser, and the origins a browser may call from
 * — over HTTP and over the socket alike — and the API's reference at /docs.
 * Shared by `main.ts` and the tests that boot `AppModule`, so those run against
 * the edge that ships.
 *
 * Call before `listen()`, on an app created with {@link APP_OPTIONS}.
 */
export const configureApp = (app: NestExpressApplication) => {
  const config: ConfigService<ApiEnv, true> = app.get(ConfigService);
  const origins = config.get('CORS_ORIGINS', { infer: true });

  // What `req.ip` is — the address an anonymous caller is rate-limited by.
  app.set('trust proxy', config.get('TRUST_PROXY', { infer: true }) ?? false);

  // In the order they run. Metrics first, so a request the parser refuses is
  // timed and counted too. CORS before the body parser: a browser can read
  // an error only from a response that carries its CORS headers.
  app.use(app.get(HttpMetrics).middleware);
  app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    assignRequestId(req, res);
    next();
  });
  app.use(helmet());
  app.enableCors({
    origin: origins,
    // Content-Disposition: the name the export's file is saved under.
    exposedHeaders: ['X-Request-Id', 'Retry-After', 'Content-Disposition'],
  });
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });

  app.useWebSocketAdapter(new AllowlistIoAdapter(app, origins));

  setUpApiDocs(app);
};

// A gateway's decorator is evaluated when its file is imported, before any
// configuration exists, so the configured origins reach socket.io here.
// They bind only a browser's polling requests — a WebSocket is not subject to
// CORS. What keeps a socket private is the token its handshake must carry.
class AllowlistIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly origins: string[],
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions) {
    // Nest types the options as complete; socket.io takes them partial, the
    // way a gateway's decorator gives them.
    return super.createIOServer(port, {
      ...options,
      cors: { origin: this.origins },
    } as ServerOptions);
  }
}
