# Relay — Billing spec (PI)

Written 2026-12-09, at the start of PI, against `stripe@23.3.0` and the Stripe API version it
pins. The plan put this off until now on purpose: subscription fields move between API versions.
One already has. Since `2025-03-31.basil` a subscription carries no billing period of its own;
each of its items does (`items.data[].current_period_end`).

What this phase answers: **which plan an account is on, what that plan lets it do, and what one
account — and the whole server — may spend on the model.** It is the condition D33 set for
giving the live server a real key.

## B1. Decisions

| # | Question | Decided 2026-12-09, by the owner |
|---|---|---|
| B1.1 | Which plans | **Free and Pro, $19 a month.** Stripe in **test mode**: no money moves, and its test card always pays |
| B1.2 | What the AI limit counts | **Products sent to the model**, per calendar month (UTC). A seller reads "37 of 100", not dollars |
| B1.3 | What caps the bill | **A daily cap for the whole server**, plus a monthly spend limit set in the Anthropic Console as the backstop |
| B1.4 | Who hosts checkout | Stripe: Checkout to subscribe, the Customer Portal to cancel or change the card. The dashboard has two buttons and no payment form |

Test mode changes what a plan limit protects. Anyone can subscribe to Pro on the live server with
`4242 4242 4242 4242`, so **a plan limit bounds one account, never the bill**. What bounds the bill
is B1.3, and the B2 limits are set so that an account on Pro costs at most what one honest seller
would.

## B2. Plans

|  | Free | Pro, $19/month |
|---|---|---|
| Products sent to the model, per month | 100 | 5 000 |
| Products in the store | 500 | 5 000 |
| API keys switched on | 1 | 5 |

**Pro holds 5 000 products, not the 50 000 first proposed** (the owner agreed, 2026-12-09). 5 000 is the most any store holds
today (D32), and for reasons a plan does not change: products are what `products/` keeps images
of for ever (about 1.2 MB a product at worst, so 6 GB a full store), and what a pipeline makes
batches from (250 batches, twelve minutes of the AI queue). With Pro free to anyone in test mode,
50 000 would let any visitor put 60 GB on the bucket and hours of image work on the server.
Raising it is a server question first: a larger instance, a lifecycle on `products/`.

The caps D32 put on every account stay as they are, on both plans: unfinished imports, image
batches, AI batches, upload slips a day, one running pipeline. They protect the shared queues from
one account and are not something a plan sells.

An account with no subscription is on Free, which is every account today. A month is the calendar
month in UTC: the AI allowance resets at 00:00 UTC on the 1st, the same moment for every account,
whatever day it subscribed.

## B3. Where the plan lives

The account's plan is a row Relay writes **only from what it fetched from Stripe**. It never takes
the plan from an event's payload, and never from the browser coming back from Checkout.

- `User.stripeCustomerId` — `String? @unique`. Set the first time the account opens Checkout.
- `Subscription` — one per account, `userId` its key: `stripeSubscriptionId`, `status` (Stripe's,
  as text), `plan` (`FREE` | `PRO`), `currentPeriodEnd`, `cancelAtPeriodEnd`, `syncedAt`. `plan` is
  worked out at sync and stored, so the worker reads it without knowing Stripe's price ids.
- `StripeEvent` — `eventId @unique`, `type`, `customerId`, `receivedAt`, `processedAt?`. The dedupe
  D23 named: a Stripe event is not a `Job`, since it has no owner until it is read.
- `UsageCounter` — `(userId, period, metric)` its key, `used Int` with `CHECK (used >= 0)`. D27's
  aggregate: `period` is `'2026-12'`, `metric` is `'ai_products'`.
- `AiSpendDay` — `day Date` its key, `costMicros BigInt`. What the server spent on the model that
  UTC day, in millionths of a dollar so it adds up exactly.
- `ApiKey.disabledAt` — `DateTime?`. Set by a downgrade, cleared by an upgrade, and distinct from
  `revokedAt`, which only the owner sets and nothing clears.

**Pro** is a subscription whose status is `active`, `trialing` or `past_due` and whose price is
`STRIPE_PRICE_PRO`. Anything else, or no subscription, is Free. `past_due` keeps Pro: Stripe is
still retrying the card, and a seller whose card expired should not lose keys their own systems
use while it does. Stripe moves the subscription on to `unpaid` or `canceled` when it gives up,
and that is the downgrade.

**Pro ends when the subscription does.** Cancelling in the Portal sets `cancelAtPeriodEnd`. The
account stays on Pro until the period ends, then Stripe deletes the subscription and the sync makes
it Free.

## B4. Flows

### B4.1 Subscribe

1. `POST /billing/checkout` (a login, not an API key). Under the account's lock: a Stripe
   customer is created if the account has none, with the idempotency key
   `relay-customer:<userId>`, so two requests at once make one. Then a Checkout Session
   (`mode: 'subscription'`, one `STRIPE_PRICE_PRO`, `client_reference_id: userId`, success and
   cancel URLs under `BILLING_RETURN_URL`). It answers `200 { url }`.
2. The browser goes to Stripe and comes back to the dashboard. **Coming back grants nothing**: the
   success URL is a page anyone can open.
3. Stripe sends `checkout.session.completed` and `customer.subscription.created`. The sync (B4.4)
   fetches the subscription and writes Pro.
4. The dashboard polls `GET /billing` for a few seconds after coming back. The webhook is answered
   once the sync is queued, not done, so the first poll may still say Free.

`POST /billing/checkout` on an account already on Pro answers `409 ALREADY_SUBSCRIBED`. So does
one whose payment Stripe holds but the webhook has not brought in yet: an account with a customer
has its subscriptions listed from Stripe first, and any that makes Pro refuses the checkout. That
read comes before the account's lock, not inside it (TECH_SPEC §7.8): it only refuses, and two
tabs opened before either paid can still both pass and make two subscriptions. The sync then keeps
the newest one, logs a warning, and the owner refunds the other in the Stripe dashboard. Test mode
makes that rare case free, so the code does not prevent it.

**A customer Stripe no longer has** — deleted in its dashboard, or with the sandbox's test data —
answers every request naming it with `resource_missing`. Checkout then forgets it, with the
subscription Relay held of it: Stripe has none either, so the account is on Free and its keys
switched to match (B5), as a sync would leave it. Then it makes a customer in its place, once,
with an idempotency key of its own (`relay-customer:<userId>:replacing:<old id>`): Stripe may
answer the account's first key with the missing customer for the rest of that day.

### B4.2 Manage

`POST /billing/portal` → `200 { url }`: a Customer Portal session for the account's customer,
returning to `BILLING_RETURN_URL`. Cancelling, the card and invoices are the Portal's. An account
that never opened Checkout has no customer: `409 NO_SUBSCRIPTION`. So is one whose customer Stripe
no longer has, which is forgotten as checkout forgets it (B4.1), leaving the account on Free and
free to subscribe anew.

### B4.3 The webhook

`POST /billing/webhook`, public, outside `/docs`, and outside the rate limits: the signature, not
the address, is what admits it.

1. **The raw body, verified.** `stripe.webhooks.constructEvent(rawBody, Stripe-Signature,
   STRIPE_WEBHOOK_SECRET)`, with Stripe's five-minute tolerance. Parsed JSON re-serialised is not
   the bytes Stripe signed. The JSON parser stays as it is for every other route, and this route
   alone reads the bytes. A bad or missing signature: `400`, and nothing is stored.
2. **Only the types that change a plan**: `checkout.session.completed` and
   `customer.subscription.{created,updated,deleted,paused,resumed}`. Any other type answers `200`
   and is not stored. The endpoint in Stripe is set to send only these.
3. **Stored once.** `INSERT … ON CONFLICT (eventId) DO NOTHING`, then the row is read back.
4. **Queued while unprocessed.** If the row has no `processedAt`, a job goes on Relay's
   `relay-billing` queue with the row's id as its BullMQ job id. A second delivery of the same event finds the job
   already waiting and adds nothing. `200` only once the job is queued. A `500` before that makes
   Stripe deliver again, and the row being there already does not stop step 4 from running again.

### B4.4 The sync

A `relay-billing` job, in the worker. It carries a `StripeEvent` id and does one thing: **make the
account's row match Stripe now**, whatever the event said.

1. Find the account by the event's `customerId`. A customer Relay did not create (one made by hand
   in the Stripe dashboard) is logged and its event marked processed.
2. In one transaction, under the account's lock: list the customer's subscriptions from Stripe
   (`status: 'all'`). Take the newest that would make Pro, or else the newest of any status. Write
   `Subscription`, and apply the plan change (B5). Mark the event processed.
3. If Stripe cannot be reached, the job is retried (5 attempts, exponential backoff from 2 s). One
   that fails every attempt is logged and removed, and its event stays unprocessed. Stripe had its
   `200` when the event was queued, so it will not deliver it again by itself: the owner resends
   it from Stripe's dashboard, which queues it again, or the customer's next event syncs the
   account anyway, since every sync fetches everything.

**Why this converges.** No step reads the event's payload for state, so the order events arrive in
is irrelevant. A `deleted` that arrives after an `updated` makes the same fetch, and the fetch sees
Stripe as it is now. The lock serialises two syncs of one account. Whichever takes it second
fetches second and writes what it saw, so an older read can never overwrite a newer one. The
transaction holds one Stripe request. The SDK gives that request 5 s and no retries of its own,
since the job's retries are the retries. The transaction is allowed 10 s, against Prisma's default
of 5, which a slow Stripe would otherwise outlast.

The fetch is also what makes a duplicate harmless where the dedupe misses it. Two syncs from one
event write the same row.

## B5. Enforcement

All three limits are read inside the transaction that acts on them, under the account's lock. The
sync takes that same lock, so a limit cannot change between the count and the write (D32).

| Limit | Where | Over it |
|---|---|---|
| Products in the store | `upsertWithinLimit`, as today, the limit from the plan | A known sku is still updated; a new one is refused and reported in the import's error file, as today |
| API keys switched on | `ApiKeysService.create` counts keys neither revoked nor disabled | `429 TOO_MANY_API_KEYS`, naming the plan and its limit |
| Products sent to the model | `ai.enrich`, before its first request (B6) | The batch's products are concluded `FAILED`, saying the limit and when it resets |

**A downgrade disables and never deletes.** Products beyond 500 stay, readable and updatable; new
skus are refused until the store is under the limit. API keys beyond one are disabled: the oldest
stays on, since it is the one an integration has used longest, and the others get `disabledAt`.
A disabled key answers `403 API_KEY_DISABLED` ("This API key was switched off when the account's
plan changed to one that allows fewer keys; upgrading switches it back on"). It can still be
revoked, and an upgrade switches the disabled keys back on, oldest first, up to the new limit.
Every sync applies the plan, changed or not, so keys already on rank first: a sync on the same plan
changes nothing, and never swaps a key the seller made to replace a revoked one for one a downgrade
switched off.

## B6. The model's spend

Two checks, both in `ai.enrich`, both before money is spent.

**The account's allowance.** Before the first request, in one transaction under the account's lock:
insert a `SideEffect` with `effectKey = '<jobId>:quota'`, `kind = 'quota'` and
`detail = { metric, period, amount }`. Then add `amount` to `UsageCounter` only where
`used + amount <= limit`. `amount` is the batch's products the model will be asked about. Products
already enriched for their current text cost nothing and are not counted (A21).

- If the `SideEffect` exists, this job already paid, and it goes on. A retry after a 429, a crash or
  a re-drive therefore never counts twice. D27 wrote the key as `<jobId>:quota:<batchIndex>`, but
  each `ai.enrich` job is exactly one batch (D23), so the job id names it.
- **A batch fits whole or not at all.** If it does not fit, nothing is counted, and its products
  are concluded `FAILED`: "The Free plan's AI allowance is used: 100 products a month, 87 used, this
  batch needs 20. It resets on 1 January (00:00 UTC)." A `FAILED` product is asked again the next
  time it is named, so a re-run after an upgrade or the reset picks it up. Batches are 20 products
  and Free allows 100, so the most a seller can lose to the whole-batch rule is one batch.
- What is counted is what was sent, whatever the model answered. The model was paid either way. A
  corrective request asks about products already counted, so it counts nothing.
- **Given back only for a batch the model never answered.** An attempt counts the batch, meets a
  busy model or a crash, and the retry finds the day's budget spent: the batch is refused, and what
  the attempt counted is given back. A job whose usage shows a request keeps it.

**The server's budget.** Before each request, the first and the corrective, `AiSpendDay` for today
is compared with `AI_DAILY_BUDGET_USD`. At or over it, the products that request would have asked
about are concluded `FAILED`: "Relay's AI budget for today is spent; name the product again after
00:00 UTC." It is checked before the allowance, so a batch the budget refuses does not use the
account's allowance either. The cost each request records (D.6) is added to `AiSpendDay` in the
transaction that records it on the job.

**A request that timed out** may still have been answered, and billed, after the worker stopped
waiting for it at 60 s. It is recorded at the most it could have cost: every byte of text sent read
as a token, which more than covers what the API adds around them, each photo at the 484 tokens its
600 px side can cost, and the reply's whole `max_tokens`,
16 000. At Sonnet's price that is up to about $0.25, some twenty batches' worth, and it keeps the budget a
ceiling whatever Anthropic charges for the request. The job's tokens show that estimate.

The check is a read, not a reservation. Requests already in flight finish and are paid, so the day
can end over the budget by what the AI queue has in flight. At about $0.013 a batch before PK, and
some $0.03–0.05 with its fields and photos until K.9 measures it, that is cents.
The Anthropic Console's monthly limit is the backstop for anything this misses. If it is ever hit,
requests fail with the provider's error, and those batches dead-letter where they can be re-driven.

`AI_DAILY_BUDGET_USD` is **required when `LLM_PROVIDER=claude`**, and unset caps nothing. Left
unset for the fake, which costs nothing real: a cap counting its pretend price would stop the load
tests. Its cost is still added to the day, so a test can set a budget and watch it run out.

## B7. API

All but the webhook take a login and refuse API keys. Billing is the account owner's, not an
integration's.

| Route | Answers |
|---|---|
| `GET /billing` | `200` — `plan`, `billingEnabled`, `subscription` (`status`, `currentPeriodEnd`, `cancelAtPeriodEnd`) or `null`, `limits` (`aiProductsPerMonth`, `products`, `apiKeys`), `usage` (`aiProducts`, `aiResetsAt`, `products`, `apiKeys`) |
| `POST /billing/checkout` | `200 { url }` · `409 ALREADY_SUBSCRIBED` · `503 BILLING_DISABLED` |
| `POST /billing/portal` | `200 { url }` · `409 NO_SUBSCRIPTION` · `503 BILLING_DISABLED` |
| `POST /billing/webhook` | `200` · `400 WEBHOOK_SIGNATURE_INVALID` · `503 BILLING_DISABLED` |

`GET /billing` works with billing off, saying so in `billingEnabled`: an account keeps the plan last synced, so it is Free unless a row synced while billing was on says Pro; deleting the `Subscription` rows puts every account back on Free. Checkout returns to `BILLING_RETURN_URL` with `?checkout=success` or `?checkout=cancelled`, the Portal with `?portal=closed`.
`BILLING_DISABLED` is any route that needs Stripe while `STRIPE_SECRET_KEY` is unset, which is the
case in every test tier and on a developer's machine without a key. The contract goes to the
dashboard's guide (`relay-front/docs/relay/`) in the same change as the routes.

## B8. Configuration

| Variable | Process | Rule |
|---|---|---|
| `STRIPE_SECRET_KEY` | API, worker | Optional; unset turns billing off (B7). A `sk_test_` key on the live server; a live key (`sk_live_`) is refused at boot |
| `STRIPE_WEBHOOK_SECRET` | API | Required with the key: the endpoint's signing secret, `whsec_…` |
| `STRIPE_PRICE_PRO` | API, worker | Required with the key: the Pro price's id, `price_…`. Not secret |
| `BILLING_RETURN_URL` | API | Required with the key: the dashboard page Checkout and the Portal return to |
| `AI_DAILY_BUDGET_USD` | worker | Required with `LLM_PROVIDER=claude` (B6) |

The plans' limits are code (`src/billing/plans.ts`), not configuration. They are what the plan
sells, and a test asserts them.

## B9. Tests

Stripe sits behind a `StripeGateway` of four calls: create a customer, a Checkout Session, a Portal
session, and list a customer's subscriptions. The tests use a fake gateway whose subscriptions a
test sets. Signatures use the real SDK: `stripe.webhooks.generateTestHeaderString` signs offline,
so the verification tested is the one that ships.

The phase's done-when, and the test that shows each:

- **The same webhook delivered twice changes state once** — the event posted twice, then the
  `StripeEvent` rows, the jobs queued and the syncs run are counted.
- **Out-of-order events still converge** — the fake's subscription is set to `canceled`, then
  `subscription.deleted` is delivered first and `subscription.updated` (whose payload says `active`)
  second. The account ends on Free.
- **Two parallel imports near the limit never exceed it** — two imports at once into a Free store
  holding 490 products, 20 new skus each. Exactly 500 products after both.
- **Access is never granted without a verified webhook** — a bad signature, a missing one, and one
  older than the tolerance are each refused with nothing stored. A completed Checkout with no
  webhook leaves the account on Free.

And for B6: one batch retried after a 429 counts once; a batch that does not fit counts nothing
and fails its products with the reset date; a day at its budget fails the next batch without
touching the allowance.

**Live, by hand, once:** `stripe listen --forward-to localhost:3000/billing/webhook`, subscribe with
the test card, watch the account become Pro, cancel in the Portal, then end the subscription with
`stripe subscriptions cancel <id> --confirm` (the period's end, now) and watch it become Free.

Run on 2026-12-14 against the owner's sandbox, a local API and worker:

- **Subscribe.** Two checkouts made one customer. Paid with 4242: `checkout.session.completed` and
  `customer.subscription.created` arrived in the same second, both answered `200`, both synced;
  `GET /billing` said Pro, active, renewing on 14 January 2027.
- **Cancel in the Portal.** One `customer.subscription.updated`. The account stayed Pro with
  `cancelAtPeriodEnd: true`. The Portal recorded it as `cancel_at` (the period's end) with
  `cancel_at_period_end: false`: the gateway reads either as ending, and reading only the flag would
  have shown "renews".
- **End.** `customer.subscription.deleted`: Free, status `canceled`; of three API keys the oldest
  stayed on and two were switched off, none revoked.
- **Twice.** `stripe events resend` of the deletion: `200`, no second row, no second sync.

On the server the same day, after PI's merge: an event destination for
`https://relay-jobs.duckdns.org/billing/webhook` (the account's own events, snapshot payloads, the
six types), its signing secret and the other three settings in `deploy/.env`. An unsigned request
then answered `400` where it had answered `503`. A new account paid with 4242 and was Pro, renewing
on 14 January 2027; cancelled in the Portal, it stayed Pro with `cancelAtPeriodEnd: true`. The
endpoint has its own signing secret: the one `stripe listen` prints verifies only what the CLI
forwards.

Learned on the way: a Portal link expires within minutes, so the dashboard asks for one on the click
and goes straight to it. A Checkout link lasts a day. The Stripe CLI may log in to the live account
first: `stripe switch` picks the sandbox, and without a terminal `stripe login` finishes with
`stripe login --complete-reauth`. Its login also expires; `stripe listen` then stops with a 401.

## B10. Not in this phase

Live mode and real payments · tax · more than one paid plan, and so proration · trials · usage
billed by Stripe (meters): Relay counts its own · a scheduled reconciliation with Stripe, for an
event Stripe stopped retrying (test mode retries for hours, not days) · a socket event when the
plan changes, which the dashboard's poll stands in for.

## B11. What the owner does

None of these goes in the chat. Each key goes straight into `.env`, or into the server's env.

1. A Stripe account, in **test mode** (no business details needed).
2. A product "Relay Pro" with a recurring price of $19 a month. Its `price_…` id is
   `STRIPE_PRICE_PRO`.
3. The test secret key, `sk_test_…`, into `.env` as `STRIPE_SECRET_KEY`.
4. The Customer Portal turned on (Settings → Billing → Customer portal), cancelling allowed.
5. For the server: a webhook endpoint at `https://relay-jobs.duckdns.org/billing/webhook` with
   the six event types in B4.3. Its signing secret goes in as `STRIPE_WEBHOOK_SECRET`. Locally, the
   Stripe CLI prints its own.
6. Before the server gets `ANTHROPIC_API_KEY` (D33): a monthly spend limit on the key's workspace
   in the Anthropic Console.
