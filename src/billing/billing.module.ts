import { Module } from '@nestjs/common';
import { EntitlementsService } from './entitlements.service.js';

// Holds no queue and no controller yet, so the worker and the API both import
// it: an import's product limit is read in the worker, an API key's in the API.
@Module({
  providers: [EntitlementsService],
  exports: [EntitlementsService],
})
export class BillingModule {}
