// First, before any module: whether the API takes the test job types is read
// from process.env as jobs.schema.ts loads, so .env must be loaded by then.
import './load-env.js';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { APP_OPTIONS, configureApp } from './configure-app.js';
import { MetricsServer } from './metrics/metrics.server.js';
import type { ApiEnv } from './config/env.schema.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    ...APP_OPTIONS,
    bufferLogs: true,
  });

  app.useLogger(app.get(Logger));
  configureApp(app);
  const config: ConfigService<ApiEnv, true> = app.get(ConfigService);

  app.enableShutdownHooks();

  await app.listen(config.get('PORT', { infer: true }));
  await app.get(MetricsServer).listen();
}

await bootstrap();
