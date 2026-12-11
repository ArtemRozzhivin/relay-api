import { Module } from '@nestjs/common';
import { EntitlementsService } from './entitlements.service.js';
import { AiAllowanceService } from './ai-allowance.service.js';

// Holds no queue and no controller yet, so the worker and the API both import
// it: an import's product limit and the model's allowance are read in the
// worker, an API key's limit in the API.
@Module({
  providers: [EntitlementsService, AiAllowanceService],
  exports: [EntitlementsService, AiAllowanceService],
})
export class BillingModule {}
