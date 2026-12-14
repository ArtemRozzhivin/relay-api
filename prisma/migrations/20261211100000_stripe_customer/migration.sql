-- The account's customer in Stripe (BILLING_SPEC B4.1): none until it first
-- opens Checkout, and unique, since a webhook's event names the customer and
-- must find one account by it.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "stripeCustomerId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "User_stripeCustomerId_key" ON "User"("stripeCustomerId");

