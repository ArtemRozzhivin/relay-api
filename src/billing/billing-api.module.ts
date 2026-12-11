import { Module } from '@nestjs/common';
import { BillingModule } from './billing.module.js';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';

// The API's half of billing: the routes a seller reaches it through. Apart
// from BillingModule, which the worker imports too, so the worker builds no
// HTTP-only service.
@Module({
  imports: [BillingModule],
  controllers: [BillingController],
  providers: [BillingService],
})
export class BillingApiModule {}
