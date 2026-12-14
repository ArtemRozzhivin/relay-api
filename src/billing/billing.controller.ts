import { Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { hours } from '@nestjs/throttler';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.types.js';
import { RateLimit } from '../common/rate-limit/rate-limit.js';
import { ApiData } from '../docs/openapi-schemas.js';
import { BillingService } from './billing.service.js';
import { billingView, stripeLinkView } from './billing.responses.js';

// A login only, never an API key: billing is the owner's, not an
// integration's (BILLING_SPEC B7). Routes refuse keys unless they allow them.
@ApiTags('Billing')
@ApiBearerAuth('session')
@Controller('billing')
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @ApiOperation({ summary: "The account's plan, its limits and its usage" })
  @ApiData(HttpStatus.OK, billingView, 'The plan as Relay last synced it')
  @Get()
  overview(@CurrentUser() user: AuthenticatedUser) {
    return this.billing.overview(user.id);
  }

  @ApiOperation({
    summary: "A link to Stripe's page to subscribe to Pro",
    description:
      'The account becomes Pro when Stripe confirms the payment to Relay, not when the browser comes back: poll `GET /billing` for a few seconds after. 409 `ALREADY_SUBSCRIBED` on Pro, or when Stripe already holds a Pro payment Relay has not synced yet; 503 `BILLING_DISABLED` on a server without Stripe.',
  })
  @ApiData(HttpStatus.OK, stripeLinkView, 'Send the browser there')
  // Each call can make a Checkout session at Stripe; a person clicks a few.
  @RateLimit(20, hours(1))
  @Post('checkout')
  @HttpCode(200)
  checkout(@CurrentUser() user: AuthenticatedUser) {
    return this.billing.checkout(user.id);
  }

  @ApiOperation({
    summary:
      "A link to Stripe's page to cancel, change the card or read invoices",
    description:
      '409 `NO_SUBSCRIPTION` for an account that never opened checkout, or whose customer Stripe no longer has (the account is then on Free); 503 `BILLING_DISABLED` on a server without Stripe.',
  })
  @ApiData(HttpStatus.OK, stripeLinkView, 'Send the browser there')
  @RateLimit(20, hours(1))
  @Post('portal')
  @HttpCode(200)
  portal(@CurrentUser() user: AuthenticatedUser) {
    return this.billing.portal(user.id);
  }
}
