-- What the model may spend (BILLING_SPEC B6): each account's monthly allowance,
-- counted in products, and the whole server's spend per UTC day. Both start
-- empty: nothing was counted before, so this month's allowance starts whole.

-- CreateTable
CREATE TABLE "UsageCounter" (
    "userId" UUID NOT NULL,
    "period" TEXT NOT NULL,
    "metric" TEXT NOT NULL,
    "used" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "UsageCounter_pkey" PRIMARY KEY ("userId","period","metric")
);

-- CreateTable
CREATE TABLE "AiSpendDay" (
    "day" DATE NOT NULL,
    "costMicros" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "AiSpendDay_pkey" PRIMARY KEY ("day")
);

-- AddForeignKey
ALTER TABLE "UsageCounter" ADD CONSTRAINT "UsageCounter_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddCheck
ALTER TABLE "UsageCounter" ADD CONSTRAINT "UsageCounter_used_not_negative"
  CHECK ("used" >= 0);
ALTER TABLE "AiSpendDay" ADD CONSTRAINT "AiSpendDay_costMicros_not_negative"
  CHECK ("costMicros" >= 0);
