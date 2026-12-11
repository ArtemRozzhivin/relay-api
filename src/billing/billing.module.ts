import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SharedEnv } from '../config/env.schema.js';
import { EntitlementsService } from './entitlements.service.js';
import { AiAllowanceService } from './ai-allowance.service.js';
import { STRIPE_GATEWAY, StripeSdkGateway } from './stripe.gateway.js';

// What both processes need: the plan's limits, read in the worker for an
// import and the model and in the API for a key; and Stripe, called by the
// API for its pages and by the worker's sync. The routes are
// BillingApiModule's.
@Module({
  providers: [
    EntitlementsService,
    AiAllowanceService,
    {
      provide: STRIPE_GATEWAY,
      inject: [ConfigService],
      // null while billing is off: no key, no Stripe (BILLING_SPEC B7).
      useFactory: (config: ConfigService<SharedEnv, true>) => {
        const key = config.get('STRIPE_SECRET_KEY', { infer: true });

        return key === undefined ? null : new StripeSdkGateway(key);
      },
    },
  ],
  exports: [EntitlementsService, AiAllowanceService, STRIPE_GATEWAY],
})
export class BillingModule {}
