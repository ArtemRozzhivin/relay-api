import {
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator.js';
import { BillingWebhookService } from './billing-webhook.service.js';

// Stripe's, not a client's: outside /docs, and outside the rate limits,
// since the signature, not the address, is what admits a request
// (BILLING_SPEC B4.3).
@ApiExcludeController()
@Controller('billing')
export class BillingWebhookController {
  constructor(private readonly webhook: BillingWebhookService) {}

  @Public()
  @SkipThrottle()
  @Post('webhook')
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string | undefined,
  ) {
    return { outcome: await this.webhook.receive(req.rawBody, signature) };
  }
}
