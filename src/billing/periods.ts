/**
 * The calendar month `at` falls in, in UTC, and when the next begins: the
 * period a monthly allowance is counted in (BILLING_SPEC B2). UTC, so every
 * account's allowance resets at the same moment whatever its timezone.
 *
 * @returns `period` as `2026-12`, and `resetsAt`, 00:00 UTC on the 1st of the
 * next month.
 */
export const monthOf = (at: Date) => ({
  period: at.toISOString().slice(0, 7),
  resetsAt: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)),
});

/**
 * The UTC day `at` falls in, as midnight: the key of the server's spend on
 * the model that day (B6), the same Date whether it is written or read.
 */
export const dayOf = (at: Date) =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

/** Dollars as the whole millionths `AiSpendDay` adds up exactly. */
export const toMicros = (usd: number) => BigInt(Math.round(usd * 1_000_000));
