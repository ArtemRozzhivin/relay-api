# Relay

[![CI](https://github.com/ArtemRozzhivin/relay-api/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ArtemRozzhivin/relay-api/actions/workflows/ci.yml)

An async job-processing API where a submitted job runs its side effect **exactly once**, or ends
in a state that says why. No lost work, no duplicated work, no silent partial work, and each of
those claims has a test that kills real processes to prove it.

**Live at [relay-jobs.duckdns.org](https://relay-jobs.duckdns.org/docs)**, with the API reference at
`/docs`.

## What it does

- **Jobs over HTTP.** `POST /jobs` with an `Idempotency-Key` answers `202` at once; a separate
  worker process runs the job, with retries and backoff, dead-lettering, cancellation, and
  re-drive one at a time or by filter — with the dead letters a filter matches listed first,
  and counted by error code.
- **CSV catalog import.** The client uploads straight to S3 with a presigned POST, so the API never
  carries the file. The worker streams it into Postgres 500 rows at a time in flat memory, resumes
  from its last committed batch after a crash, and leaves a downloadable report of the bad rows.
- **Product images.** The worker downloads each product's image from the seller's URL through a
  guard that reaches only public addresses, so a URL cannot point it at the cloud metadata
  service, and stores three WebP sizes in S3.
- **AI enrichment.** A language model gives each product a category from a fixed list, some tags,
  its attributes (brand, color, material, size, gender, age group), a title and description for
  search results, and a description where it has none — all from the product's own text and photo,
  never guessed — and every answer is checked before anything is written. The model is Claude when you give
  the worker a key, and otherwise a deterministic fake that needs no key and costs nothing.
- **Pipelines.** `POST /pipelines` imports a catalog, fans out into enrichment and image batches —
  a product with an image is enriched once its photo is made, so the model sees it — and sums up
  what they did once the last one finishes.
- **A searchable catalog.** `GET /products` pages by sku, searches the sku and name, and filters by
  price, currency, enrichment state and category, counting the matches. The enrichment state a
  filter matches is the one the list reports, worked out in SQL from the same hash.
  `GET /products/export` gives the same match as one CSV file, streamed, with the AI's work
  beside the import's own columns, so the file can be edited and imported back.
- **Limits per account.** Caps on unfinished jobs, one running pipeline, a store's products (500
  on Free, 5 000 on Pro) and 20 uploads a day, so one account cannot fill the queues or the bucket
  for the others; and no photos sent to the model for the rest of a day once it has refused five
  of an account's, so one account cannot put the server's AI key at risk.
- **API keys** for a seller's own scripts, with read and write scopes, and the reference at `/docs`.
- **Plans.** Free and Pro, sold through Stripe in test mode: Checkout to subscribe, the Customer
  Portal to cancel ([BILLING_SPEC](docs/BILLING_SPEC.md)). Only Stripe's signed webhook changes a
  plan: the worker then reads the subscription back from Stripe, so events repeated or out of order
  change nothing. Billing is off until `STRIPE_SECRET_KEY` is set; an account then keeps the plan
  last synced, Free if it never subscribed.
- **Live progress.** Status and progress reach the browser over Socket.IO, while `GET /jobs/:id`
  stays the source of truth a client reconciles with after a reconnect.

## How it fits together

```mermaid
flowchart LR
    client(["Client<br/>the dashboard or a seller's script"])

    subgraph API["API process"]
        routes["HTTP routes"]
        relay["Outbox relay"]
        socket["Socket.IO"]
    end

    subgraph Worker["Worker process"]
        handlers["import.csv · image.process · ai.enrich"]
    end

    pg[("Postgres<br/>the source of truth")]
    redis[("Redis<br/>BullMQ · pub/sub")]
    s3[("S3")]
    web["Seller image URLs<br/>public addresses only"]
    llm["Claude, or a built-in fake"]

    client -->|"POST /jobs → 202"| routes
    routes -->|"the Job and its Outbox row,<br/>in one transaction"| pg
    routes -->|enqueue| redis
    pg -.->|unpublished rows| relay
    relay -->|"publishes what the API did not"| redis
    redis -->|"at least once"| handlers
    handlers -->|"conditional UPDATE<br/>under its lease"| pg
    handlers --> s3
    handlers --> web
    handlers --> llm
    handlers -->|job.updated| redis
    redis -->|job.updated| socket
    socket -->|live progress| client
    client -->|"presigned POST:<br/>the file skips the API"| s3
```

Postgres is the source of truth and Redis only delivers, at least once. Every write a worker makes
is a conditional `UPDATE` carrying the lease it claimed the job with, so a worker the queue has
given up on matches no rows. A job reaches Redis from the request that made it or, if that
process died first, from the outbox relay, which publishes every row the API did not.

## What is guaranteed, and how it is proven

Each row is a test in [`test/assertions/`](test/assertions) that starts the real API and worker as
separate OS processes against real Postgres, Redis and S3. Each one also checks that the event it
is about really happened, such as a worker dying mid-job, so it cannot pass on a run that proved
nothing.

| Guarantee                                                 | How the test attacks it                                           |
| --------------------------------------------------------- | ----------------------------------------------------------------- |
| A retried submit creates one job                          | Concurrent submits under one key (A1)                             |
| A worker killed mid-charge charges once                   | `SIGKILL` while jobs are running, then restart (A3)               |
| A frozen worker cannot overwrite the one that replaced it | `SIGSTOP`, let another worker take the job, `SIGCONT` (A3b, A3c)  |
| A crash between commit and enqueue loses nothing          | A fault injected at exactly that point; the outbox recovers (A6)  |
| A job the queue gives up on still finishes                | Stalls past BullMQ's limit, with and without its event (A5b, A5d) |
| A cancelled job stops at a safe point                     | Cancel mid-batch: whole batches only (A11)                        |
| Progress never moves backwards                            | Reports from a stale attempt are refused (A12)                    |
| An import killed mid-file resumes rather than restarts    | `SIGKILL` while a batch is held on a row lock (A14)               |
| The same file submitted twice imports once                | Two submits, one key, one catalog (A15)                           |
| One request id finds everything it caused, in both logs   | A job fails, is re-driven; both processes' logs read back (A28)   |
| A model's answer is checked before anything is written    | Bad JSON, an unlisted category, a long title, a link (A19)        |
| A provider's rate limit slows only the jobs that call it  | AI jobs limited to 1 a second; other jobs run at once (A29)       |
| A busy AI provider slows the queue and fails no job       | A 429 on a one-attempt job: the queue waits, the job runs (A20)   |
| Enriching an unchanged product again costs nothing        | A second run on the same text asks the model nothing (A21)        |
| A pipeline writes each of its batches once                | Two fan-outs fail after writing; their retries write none (A23)   |
| A pipeline's summary job survives a crash                 | API down and worker killed around the last batch (A24)            |
| A failed batch does not fail its pipeline                 | One batch dead-letters; the pipeline ends with errors (A22)       |
| A revoked API key stops working on the next request       | Revoke, then use it at once, same process (A25)                   |
| An API key's secret is in no row and no log line          | Every text column of every table, both logs (A26)                 |

The full list, with the SQL each test checks, is §14 of the
[technical specification](docs/TECH_SPEC.md#14-verification-plan).

## Measured

| What | Result |
| --- | --- |
| Sustained load | 50 jobs a second for 10 minutes: a submit answered in 4.9 ms at p95, 7.7 ms at p99 |
| Burst | 2 000 submits taken in under 3 s, some 700 a second |
| Ceiling | 100 jobs a second as built; 300 with 20 slots a worker, a submit 25 ms at p95 |
| Nothing lost or doubled | 62 402 jobs: every submit accepted, every job finished, none claimed twice. With a worker killed mid-run, each of 6 000 charges was written once |
| Paging | The last page of 20 000 products in 0.019 ms by cursor, against 6.3 ms by offset |
| On the server | 100 of the heaviest images in 41 s on two Graviton vCPUs, with no stall |
| A release | About 4 minutes from a green CI to live: the images built in 3, the server switched in 55 s |
| A restore | The server's nightly dump, 32 KB, into an empty database in 3 s, every table equal by count and checksum |
| AI cost | A batch of 20 products with photos: $0.062 on Claude Sonnet 5.5, $0.0038 on Haiku 5.5, in about 18 s; a full Pro store of 5 000 about $15.50 or $0.95 (K.9) |
| Tests | 1219: 529 unit, 640 integration and 50 assertions. 94% of lines and 88% of branches covered by the unit and integration tiers together |

The load figures come from k6 against _the box_: the API, two workers and Redis on two pinned
cores and 4 GB, in Docker on a laptop ([§15.3](docs/TECH_SPEC.md#153-phase-10--written-2026-11-26)).
It stands in for a small server; they were not measured on one. The server figures are from the AWS `t4g.small` the live API runs on
([§15.4](docs/TECH_SPEC.md#154-phase-11--written-2026-12-04)); paging is
[D14](docs/TECH_SPEC.md#16-open-decisions-register), and the AI cost
[D33](docs/TECH_SPEC.md#16-open-decisions-register). Coverage was measured on 2026-12-08.

## Stack

NestJS 12 (ESM) · TypeScript · Prisma 7 · PostgreSQL 17 · Redis 7 and BullMQ · AWS S3 · Socket.IO ·
Zod · Claude API · Stripe · Vitest · GitHub Actions

## Run it locally

Needs Node 24 (see `.nvmrc`), Docker, and an S3 bucket with an IAM user allowed into it alone. The
one-time AWS setup is in [§13.4 of the specification](docs/TECH_SPEC.md#134-local-stack).

```bash
npm ci
cp .env.example .env         # then set AWS_REGION, S3_BUCKET and the AWS key pair
docker compose up -d         # Postgres and Redis
npm run db:migrate
npm run db:generate:client

npm run start:dev            # API on http://localhost:3000
npm run start:worker:dev     # the worker, in a second terminal
```

`GET /health` answers while the process is up; `GET /ready` also checks Postgres and Redis.
Set `METRICS_PORT` on either process to have it serve Prometheus metrics on that port
([§12.3](docs/TECH_SPEC.md#123-metrics)).
Behind a reverse proxy, set `TRUST_PROXY` to it, or every client shares the rate limits of the
proxy's address ([§15.2](docs/TECH_SPEC.md#152-phase-8--written-2026-11-12)).

To make an account an admin — needed for `GET /admin/api-keys` and `POST /admin/api-keys/revoke` —
register it, then run the line below and log in again; the role reaches the token at the next
login or refresh.

```bash
echo "UPDATE \"User\" SET role = 'ADMIN' WHERE email = 'you@example.com';" | npx prisma db execute --stdin
```

## A real model for AI enrichment

Enrichment uses the fake until you switch it on in `.env`:

```bash
LLM_PROVIDER=claude
LLM_MODEL=claude-sonnet-5-5       # or claude-haiku-5-5, claude-opus-5-5
ANTHROPIC_API_KEY=...             # from console.anthropic.com; the worker reads it
AI_DAILY_BUDGET_USD=1             # the most the server spends on the model in a UTC day
```

Every request is billed to that key. A batch of 20 products with photos, measured on 2026-12-17,
cost $0.062 on Sonnet 5.5 (12 579 tokens in, 3 689 out) and $0.0038 on Haiku 5.5, so a full
store of 5 000 costs about $15.50 on Sonnet and $0.95 on Haiku; without photos, less. Set
`AI_DAILY_BUDGET_USD` from those: $5 a day covers some 80 batches, 1 600 products, on Sonnet.
Two limits come before the
model is asked: each account's allowance for the month (100 products on Free, 5 000 on Pro), and
`AI_DAILY_BUDGET_USD` for the whole server, which the worker needs with `claude`
([BILLING_SPEC](docs/BILLING_SPEC.md) B6). Set a spend limit on the key's account in the Anthropic
Console as well, for anything they miss. `npm run test:live` checks the key and the
setup: it asks the real model about three products, then runs a pipeline of 24 through the API and a
worker, so it needs the stack running, as the assertions do. It also measures PK on Sonnet and
Haiku: products whose answers are known — a brand, a men's product, `Mug` alone, a color only the
photo shows, a link printed in a photo — and a batch of 20 with photos, timed and priced. It costs
about fifteen cents; `LIVE_REPORT=<file>` keeps the figures.

## Billing on your machine

Billing is off until `.env` has a Stripe **test-mode** key; with it, Checkout, the Portal and the
webhook work against Stripe's sandbox, where no real money moves
([BILLING_SPEC](docs/BILLING_SPEC.md) B11). In Stripe's dashboard, in test mode: a product with a
recurring price of $19 a month, and the Customer Portal turned on. Then:

```bash
# .env — straight from Stripe's dashboard, never through a chat or a commit
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PRICE_PRO=price_...
BILLING_RETURN_URL=http://localhost:3001/settings/billing

brew install stripe/stripe-cli/stripe && stripe login
stripe switch   # the sandbox the key comes from: the CLI may start on the live account
# The local signing secret, into .env without showing it:
echo "STRIPE_WEBHOOK_SECRET=$(stripe listen --print-secret)" >> .env
# Stripe's events, sent to the local API while this runs:
stripe listen --forward-to localhost:3000/billing/webhook \
  --events checkout.session.completed,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,customer.subscription.paused,customer.subscription.resumed
```

Restart the API and the worker after changing `.env`. Pay with the card `4242 4242 4242 4242`, any
future date and any CVC.

## Tests

| Tier        | Command                    | What it covers                                                          |
| ----------- | -------------------------- | ----------------------------------------------------------------------- |
| Unit        | `npm test`                 | Services, schemas and pure helpers, in memory                           |
| Integration | `npm run test:integration` | The HTTP contract and the handlers, against real Postgres, Redis and S3 |
| Assertions  | `npm run test:assertions`  | The guarantees above, with real API and worker processes; ~18 minutes   |

CI runs all three on every pull request. They always use the fake model, whatever `.env` says.
The engine's tests also run on two job types of their own: `MOCK`, which sleeps as long as it is
told, and `CHARGE`, which writes a ledger row. The API takes them only with `TEST_JOB_TYPES=true`,
which every test tier and the load box set themselves; the live API does not.
Set `RELAY_WORKER_CPUSET=0,1` to run the assertions' workers in the load box's image on two pinned
cores, as a small server would; build it first with `docker compose -f load/compose.yml build api`.
`npm run test:live` is the one that calls the real one, and only by hand.

### Watch one guarantee hold

A3 is the headline. Six charges run; the worker is `SIGKILL`ed once every ledger row is written;
a second worker takes the jobs back; each charge is still written once. With the stack from _Run
it locally_ up, and no API or worker of your own running (the harness starts its own, and refuses
to start beside a stray one):

```bash
npm run test:assertions -- a3-crash-mid-charge
```

It builds, then runs the API and both workers as separate OS processes, in about a minute. Any
other row of the table runs the same way, by its file's name in
[`test/assertions/`](test/assertions).

## Load tests

The load tests run against _the box_: the API, two workers and Redis pinned to two cores and 4 GB,
as on a small VPS, in a Docker project of its own with its own database
([§15.3](docs/TECH_SPEC.md#153-phase-10--written-2026-11-26)).

```bash
load/run.sh sustained    # 50 submits a second for 10 minutes
load/run.sh burst        # 2 000 at once
load/run.sh kill         # sustained, with a worker killed at minute 5
load/run.sh starvation   # slow jobs, then fast ones behind them
```

Each run starts a fresh box, seeds accounts with API keys, runs the scenario with k6, waits for
every job to finish and checks the targets; it exits non-zero when one is missed. The numbers land
in `load/results/`, with the commit they measured; the runs behind §15.3's results are kept in
`load/reports/`. To find the highest rate the box holds, try rising rates, two minutes each, until
one misses a target:

```bash
load/ceiling.sh 50 75 100 125
WORKER_CONCURRENCY=20 load/ceiling.sh 100 150 200   # with more of the workers' slots
```

To use the box by hand:

```bash
docker compose -f load/compose.yml up -d --build --wait   # build the image, migrate, start
docker compose -f load/compose.yml run --rm seed          # 100 accounts with API keys
docker compose -f load/compose.yml down -v                # throw it all away
```

The box's API answers on port 3100 and its Postgres on 5433.

## Deployment

One server runs everything from [`deploy/compose.yml`](deploy/compose.yml): Caddy for HTTPS, the
API, a worker, Redis and Postgres. Only Caddy is reachable from outside
([§15.4](docs/TECH_SPEC.md#154-phase-11--written-2026-12-04)). Its worker runs the fake model
until billing is live there ([D33](docs/TECH_SPEC.md#16-open-decisions-register), PI).

**A merge to `main` releases itself.** Once CI passes,
[`deploy.yml`](.github/workflows/deploy.yml) builds the images on an ARM runner, pushes them to
GHCR tagged with the commit, and has the server pull them through AWS Systems Manager. No SSH from
GitHub, and no AWS key stored in it. Actions → Deploy → _Run workflow_ releases `main` again.

On the server, from `deploy/`, with a `.env` made from [`deploy/.env.example`](deploy/.env.example):

```bash
./release.sh <commit>                 # what the workflow runs: that commit's images, migrate, start
docker compose exec backup backup.sh  # a backup now; one runs every night at 03:00 UTC anyway
```

Backups go to the bucket under `backups/`, and `restore.sh latest` reads the newest back into an
empty database ([`deploy/backup/`](deploy/backup)).

A setting changed in `deploy/.env` applies on `docker compose up -d --wait`, which recreates the
containers it reaches. The server runs the fake model until that file sets `LLM_PROVIDER=claude`,
`ANTHROPIC_API_KEY` and `AI_DAILY_BUDGET_USD`; set the Console's spend limit on the key first.

To try the same setup on a laptop first, with images built here, `localhost` and placeholder
secrets:

```bash
docker compose -f deploy/compose.yml -f deploy/compose.build.yml \
  --env-file deploy/rehearsal.env up -d --build --wait
curl -k https://localhost:8443/health
docker compose -f deploy/compose.yml --env-file deploy/rehearsal.env down -v
```

## Documentation

- [`docs/TECH_SPEC.md`](docs/TECH_SPEC.md): what the system does and why: the data model, the
  state machine, the reliability rules, and every decision with its trade-offs.
- [`docs/BILLING_SPEC.md`](docs/BILLING_SPEC.md): the plans and their limits, how Stripe's
  webhook changes a plan, and what the model may spend.
- [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md): the milestones and where each one
  stands.
- **The API reference** is served by the API itself, at `/docs` (`http://localhost:3000/docs`
  locally), with the OpenAPI document at `/docs/openapi.json`. It covers signing in with a session
  or an API key, and every route a client calls.

## License

[MIT](LICENSE)
