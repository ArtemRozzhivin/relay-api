import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { ApiEnv } from '../config/env.schema.js';
import {
  BILLING_API_SETTINGS,
  BILLING_SETTINGS,
  billingApiSettings,
  type BillingSettings,
} from './billing-settings.js';
import { BillingModule } from './billing.module.js';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { BillingWebhookController } from './billing-webhook.controller.js';
import { BillingWebhookService } from './billing-webhook.service.js';
import { BILLING_QUEUE } from './billing-queue.js';

// The API's half of billing: the routes a seller reaches it through, and the
// webhook Stripe does. Apart from BillingModule, which the worker imports too,
// so the worker builds no HTTP-only service.
@Module({
  imports: [BillingModule, BullModule.registerQueue({ name: BILLING_QUEUE })],
  controllers: [BillingController, BillingWebhookController],
  providers: [
    BillingService,
    BillingWebhookService,
    {
      provide: BILLING_API_SETTINGS,
      inject: [ConfigService, BILLING_SETTINGS],
      useFactory: (
        config: ConfigService<ApiEnv, true>,
        billing: BillingSettings | null,
      ) => billingApiSettings(config, billing),
    },
  ],
})
export class BillingApiModule {}
