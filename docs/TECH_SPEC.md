# Relay — Technical Specification

**Version:** 0.1 · **Started:** 2026-09-01 · **Status:** in implementation — progress in
`docs/IMPLEMENTATION_PLAN.md`, changes in §18

An async job-processing API. Clients submit jobs that are too slow or too important to run
inside a request; a fleet of workers processes them in the background; clients watch progress
in realtime over a WebSocket.

**v1 is phases 1–11.** Sections 1–14 specify phases 1–7 in full. Phases 8–11 are in scope with
their objectives fixed in §15; their detail is written at the start of each phase, when the
measurements they depend on exist.

Sections marked **DECISION** carry the options considered and their consequences. Each is
stamped **RESOLVED** or **DEFERRED — phase N** with the trigger that will force it; §16 indexes
both. A deferred decision is open by design: the phase that forces it is also the phase that
supplies the evidence to settle it.

---

## 1. The invariant

> **Every submitted job runs to completion exactly once — even when a worker crashes mid-job,
> the network drops, or the client retries the same request.**

Stated so it can be falsified:

> For **N** submissions carrying **K** distinct idempotency keys, when the queue has drained:
> exactly **K** `Job` rows exist, exactly **K** jobs are in a terminal state, and the
> side-effect ledger contains exactly **K** rows — regardless of how many workers were killed
> during the run.

Every rule below exists to serve that sentence. A design choice that does not defend it is
scope, not architecture.

**The two things that make it hard**, and which no `try/catch` inside a request can fix:

1. **Work must leave the request lifecycle**, so it can outlive the connection and survive
   process death.
2. **A queue only guarantees at-least-once delivery.** BullMQ will redeliver a job whose worker
   died. It does not promise exactly-once — that is this application's job, and the tool for it
   is the database's unique constraint, not the queue.

The governing principle: *the database is the guarantee; application logic is only the
coordinator.* A unique constraint is what prevents a card being charged twice — not the care
taken by the code around it.

---

## 2. Scope and non-goals

### In scope for v1

- User registration and login; JWT access tokens with refresh-token rotation.
- Submit a job (`202 Accepted`), read one, list your own.
- A worker process, separate from the API, consuming a Redis-backed BullMQ queue.
- Idempotency at both the submit boundary and the side-effect boundary.
- Retries with exponential backoff and jitter; a dead-letter path.
- Realtime `job.updated` events over a WebSocket, authenticated on connect.
- Liveness and readiness endpoints for both processes.
- Prometheus metrics, rate limiting, and HTTP hardening.
- An automated test suite covering the reliability assertions, running in CI.
- A load test that holds the invariant under contention, with numeric targets.
- A hand-provisioned VPS deployment behind Caddy, on a real domain over HTTPS.

### Job types in v1

Two deliberately fake types exercise the *machinery*, which is the subject; the product phases
add real ones on top of it. **The fake two are the tests' alone** (2026-12-09): the API takes them
only with `TEST_JOB_TYPES` on (§11), which every test tier and the load box set and production does
not. Off, a submit naming one is a `400` like any unknown type, and neither is in `/docs`, the
`type` filters or the metrics.

| Type | Behaviour | Why it exists |
|---|---|---|
| `MOCK` | Sleeps `durationMs` spread over `steps` intervals, reporting progress after each. With probability `failureRate` it throws just past the halfway step, so a failed attempt leaves progress behind | Drives the queue, retries, backoff, the dead-letter path and progress deterministically |
| `CHARGE` | Writes one row to the side-effect ledger, logs "charged". No gateway, no network | The job whose double-execution is observably wrong — the subject of A1/A3 |
| `import.csv` | Reads a seller's uploaded CSV from S3 and upserts it as products, a checkpointed batch at a time; invalid rows go to an error report (§6.3b) | The first real job: long, resumable, partly failing (PB) |
| `image.process` | Downloads the named products' images through the guarded downloader and stores three WebP sizes in S3; in a pipeline, then hands its products on to `ai.enrich` (§6.3c, §6.3e) | Untrusted URLs, and per-item failure inside one job (PC) |
| `ai.enrich` | Asks a language model for each named product's category, tags, attributes, SEO title and description, and a description where it has none, behind `LlmProvider`: a deterministic fake by default, with no key, or Claude when configured (§6.3d) | Output that cannot be trusted, a provider's 429, and a cost per job (PD) |
| `pipeline.finalize` | Written by the server only, when a pipeline's last job finishes: sums what its jobs did into the pipeline's summary (§6.3e) | Fan-in: the parent that runs once, after every child (PE) |

`MOCK` must `await`, never spin. A CPU-blocking processor starves the event loop, fails to renew
its BullMQ lock, and stalls itself — a self-inflicted redelivery that invalidates every
reliability measurement (§7.6).

### Explicit non-goals (v2)

Real payment or email side effects · real heavy processing (transcode) · a real, paid language
model on a public deployment before an account's AI spend is limited (D33) · general job DAGs and
workflow orchestration (v1 has one fixed pipeline shape, §6.3e) · scheduled/repeating jobs (BullMQ Job Schedulers) · multi-tenant
billing · Kubernetes or autoscaling · distributed tracing across services · any frontend
(the realtime contract is verified by a scripted socket client; a dashboard is a separate
deliverable and is not what §9 is specified against) · GraphQL · read replicas.

---

## 3. Process topology

Four processes, two of them ours, and one service outside them: the S3 bucket (D29).

```
                    ┌──────────────────────────┐
   HTTP  ─────────▶ │  API      (Nest, HTTP)   │ ─────┐
   WS    ─────────▶ │  + WebSocket gateway     │      │
                    └──────────────────────────┘      │
                            │           │             │
                       (produce)     (read)           │
                            ▼           ▼             │
                    ┌───────────┐  ┌──────────┐       │
                    │   Redis   │  │ Postgres │ ◀─────┘
                    └───────────┘  └──────────┘
                            ▲           ▲
                       (consume)     (write)
                            │           │
                    ┌──────────────────────────┐
                    │  WORKER  (Nest, no HTTP) │
                    │  BullMQ processor        │
                    └──────────────────────────┘
```

| Process | Nest bootstrap | Owns | Never does |
|---|---|---|---|
| **API** | `NestFactory.create()` (HTTP + WS) | Auth, job submission, job reads, the socket server, signing S3 upload and download links | Instantiate a BullMQ `Worker`. Execute job side effects. Carry a file's bytes. |
| **WORKER** | `NestFactory.createApplicationContext()` (no Nest HTTP server) | The `@Processor`, the stranded-job sweep, all side effects, all status transitions after `QUEUED`, every read and write of a file in S3, every request to a seller's image URL (§7.9) and to the language model | Serve the API: its only HTTP is `GET /metrics` on `METRICS_PORT`, when set (§12.3). Hold client sockets. |

**S3** holds files, never state a job's correctness depends on: a client uploads a CSV straight to
the bucket with a presigned POST, and downloads error reports and product images through signed
links; the worker reads uploads and writes reports and image sizes.

**The single most important structural rule in this document:** the module that declares the
`@Processor` must **not** be reachable from the API's root module. `BullModule.registerQueue()`
plus a `WorkerHost` class in the same module makes that process a *consumer*. If `AppModule`
transitively imports it, the API silently becomes a second worker — real concurrency is double
what this spec claims, and "kill the worker" (assertion A3) tests nothing because the API is
still processing. §10 defines two disjoint root modules to make this structurally impossible
rather than merely discouraged.

Both processes connect to the same Postgres, the same Redis and the same bucket. They share code
through importable modules, never through a shared root.

---

## 4. Data model

Postgres via Prisma. Constraints listed as **DB** are enforced by the database and hold even if
every line of application code is wrong; constraints listed as **APP** are policy.

### 4.1 `User`

| Column | Type | Constraints |
|---|---|---|
| `id` | `uuid` | PK |
| `email` | `text` | **DB** unique. Lower-cased on the way in, so one address is one account in any case; **DB** `CHECK (email = lower(email))` |
| `passwordHash` | `text` | argon2id |
| `role` | `Role` enum | `USER` \| `ADMIN`, default `USER` |
| `stripeCustomerId` | `text?` | **DB** unique. The account's Stripe customer, made at its first checkout (BILLING_SPEC B4.1). Internal — never in a response |
| `createdAt` / `updatedAt` | `timestamptz(6)` | |

### 4.2 `RefreshToken`

| Column | Type | Constraints |
|---|---|---|
| `id` | `uuid` | PK |
| `userId` | `uuid` | **DB** FK → `User`, `ON DELETE CASCADE` |
| `tokenHash` | `text` | **DB** unique. SHA-256 of the opaque token — the token itself is never stored |
| `expiresAt` | `timestamptz(6)` | |
| `revokedAt` | `timestamptz(6)?` | Rotation sets this on the presented token |

### 4.3 `Job` — the core table

| Column | Type | Constraints / notes |
|---|---|---|
| `id` | `uuid` | PK. This is the id returned to the client and the only thing put on the queue (§8.3) |
| `userId` | `uuid` | **DB** FK → `User`, `ON DELETE CASCADE` |
| `type` | `text` | A value from the `JOB_TYPES` tuple (`MOCK` \| `CHARGE` \| `import.csv` \| `image.process` \| `ai.enrich` \| `pipeline.finalize` today; the last only the server writes, §6.3e). Not a DB enum — the submit schema and the handler registry are the authority (D21) |
| `payload` | `jsonb` | Validated per-type at the edge (§6.4) |
| `status` | `JobStatus` enum | See §5 |
| `attempts` | `int` | Default `0`. Incremented by the worker when it *claims* the job. The retry budget, reset by a re-drive — so **not** the ownership token |
| `lease` | `int` | Default `0`. The ownership token: every claim increments it and nothing resets it, so no two deliveries — in one life or across a re-drive — ever share one (D7). Every write a worker makes on a job it claimed carries `lease = <claimed>`. A counter, not a time: it fences a stale writer, it does not expire. Internal — never in a response |
| `maxAttempts` | `int` | Default `5`. **DB** `CHECK (maxAttempts BETWEEN 1 AND 20)` |
| `idempotencyKey` | `text` | See D1 |
| `requestHash` | `text?` | SHA-256 of the canonical submit body, so a reused key with a different body is refused (D28). Internal — never in a response. `NULL` on rows from before it was stored, which can only be replayed |
| `result` | `jsonb?` | Set on `SUCCEEDED` |
| `error` | `jsonb?` | `{ code, reason?, message, attempt? }` — set on every failed attempt, last one wins; cleared when the job succeeds or is re-driven. `code` is `ATTEMPT_FAILED` while the job waits for a retry (a job cancelled meanwhile keeps it), otherwise how the job died, one of `DEAD_LETTER_CODES`. `reason` is a handler's own name for a terminal failure, such as `IMPORT_MOSTLY_INVALID`, so a client can tell one from another without reading `message`. `message` is written for the job's owner (§7.7). `attempt` is absent on `DELIVERY_ABANDONED`: the queue gave the job up outside any attempt |
| `progress` | `jsonb?` | `{ processed, total?, message? }` (D25). Written outside any status transition, under the ownership token (`lease`) **and** a `processed <=` predicate, so it can never move backwards. Cleared by a re-drive |
| `checkpoint` | `jsonb?` | How far the job's committed work reaches, in a shape its handler owns (D26). Written in the **same transaction** as the batch it describes, under `lease`, so it never claims work that did not commit; an attempt that lost the job has its batch rolled back with it. **Kept** by a re-drive, cleared by `?from=start`. Internal — never in a response |
| `cancelRequested` | `boolean` | Default `false`. The owner's request; `CANCELLED` is the worker's answer (D22). Set only while the job is unfinished, so a cancel of a finished job leaves no trace. Cleared by a re-drive |
| `effectCommitted` | `boolean` | Default `false`. Set in the transaction that commits the job's one irreversible effect — a charge's ledger row — under the lease (`context.commitEffect`). From then on only the job's handler may finish it: a cancel that runs no handler is refused (§5.2). Never reset, a re-drive included: the effect is still real. **DB** `CHECK (NOT (effectCommitted AND status = 'CANCELLED'))` |
| `correlationId` | `text` | The submitting request's id. Carried onto the queue so worker logs join API logs (§12.1) |
| `createdAt` | `timestamptz(3)` | Milliseconds, not microseconds: the list's cursor carries it through a JS `Date`, which holds no finer, and a rounded cursor would skip a job created microseconds after the one a page ended on (D14) |
| `updatedAt` | `timestamptz(6)` | |
| `startedAt` | `timestamptz(6)?` | The latest claim. Cleared by a re-drive |
| `finishedAt` | `timestamptz(3)?` | Terminal transition. Milliseconds, like `createdAt`: the dead-letter list's cursor carries it through a JS `Date` too (D14) |
| `tokensIn`, `tokensOut` | `int` | Default `0`. What the job's requests to a language model used, over every attempt and life (§6.3d). Added to as each reply arrives, never reset — not by a re-drive either |
| `estimatedCostUsd` | `numeric(12,6)` | Default `0`. What those replies cost at the provider's price when each arrived. A number in a response, under `modelUsage` with the two counts |
| `pipelineId` | `uuid?` | **DB** FK → `Pipeline`, `ON DELETE CASCADE`. The pipeline the job belongs to: its import, its batches and its `pipeline.finalize` (§6.3e). `NULL` for a job submitted on its own |
| `pendingInPipeline` | `boolean` | Default `false`. True while the job holds one of its pipeline's `pendingChildren`: set when the import or a batch is written, cleared in the transaction of the job's first terminal transition, which takes one off the counter (D24). Never set again, a re-drive included, so no job takes one off twice. Internal — never in a response. **DB** `CHECK (NOT pendingInPipeline OR pipelineId IS NOT NULL)` |

**Indexes**

- **DB** `UNIQUE (userId, idempotencyKey)` — *the* guarantee behind assertion A1. Scoped per user
  so one tenant's key can never collide with another's (see D1).
- `(userId, createdAt DESC, id DESC)` and `(userId, status, createdAt DESC, id DESC)` — the job
  list's order without and with a status filter, so a page is a range of an index rather than a
  sort of every job the caller has (D14).
- `(userId, status, finishedAt, id)` — the dead-letter list's order and the bulk re-drive's, so a
  page or a batch is a range of an index rather than a sort of every dead letter the account has
  (D11, D14). Measured over one account's 20 000 dead letters: the first page 0.06 ms against
  10.1 ms, a re-drive batch of 1000 0.23 ms against 5.6 ms. Not partial: Prisma sends the status
  as `CAST($1::text AS "JobStatus")`, which the planner cannot match to an index's `WHERE`, so a
  partial index on dead letters was never chosen.
- `(pipelineId, type, status)` — a pipeline's jobs, which `pipeline.finalize` reads and
  `GET /pipelines/:id` counts (§6.3e).
- `(status)` partial `WHERE status IN ('QUEUED','RUNNING')` — operational "what is in flight".
- `(type)` partial `WHERE status = 'DEAD_LETTERED'` — the dead-letter count every metrics scrape
  takes across all accounts (§12.3), which no index leading with `userId` can serve. That count
  is written in SQL with the status in it, for the reason above: as a Prisma query it read every
  job.

**DB** `CHECK (attempts >= 0)`. **DB** `CHECK` that `tokensIn`, `tokensOut` and `estimatedCostUsd`
are never negative.

**DB** `CHECK ((status IN ('QUEUED','RUNNING')) = (finishedAt IS NULL))` — a job has a
`finishedAt` exactly when it is finished. Every transition into `SUCCEEDED`, `DEAD_LETTERED` or
`CANCELLED` stamps it, and a re-drive, the one way back, clears it. The dead-letter list's cursor
relies on it: a dead letter without `finishedAt` would sort last, end a page on a value the
cursor cannot carry, and be re-driven without ever being listed.

> `attempts <= maxAttempts` was specified and had to be dropped — it is unsatisfiable. The two
> counters count different things: `Job.attempts` is incremented by `claim()` on **every
> delivery**, while BullMQ's retry budget (`attemptsMade`) is incremented only on an **actual
> failure**. A stalled redelivery therefore consumes one of ours and none of BullMQ's, so
> `attempts` can legitimately exceed `maxAttempts` by the number of stalls. The dead-letter
> boundary is a policy decision in the worker; the database only enforces that the counter is
> sane. (The migration's own comment states the mechanism imprecisely — it says BullMQ redelivers
> "in addition to its configured retries", which is true of our counter, not of `attemptsMade`.)

### 4.4 `SideEffect` — the effect-level ledger

This table is what makes the difference between "we didn't create two rows" and "we didn't charge
the card twice." It is written **in the same transaction as the effect it records**.

| Column | Type | Constraints |
|---|---|---|
| `id` | `uuid` | PK |
| `effectKey` | `text` | **DB** unique. Deterministic, derived from the job — never from a clock or a random source |
| `jobId` | `uuid` | **DB** FK → `Job` |
| `kind` | `text` | e.g. `charge` |
| `detail` | `jsonb` | What was done (amount, reference) |
| `createdAt` | `timestamptz(6)` | |

A retry of an already-executed effect attempts the same insert, hits the unique violation
(Prisma `P2002`), and treats it as "already done" — skip the effect, proceed to record success.
**The insert is the check.** A `SELECT` first is an optimisation, never the guard (§7.3).

### 4.5 `Outbox` — phase 6, specified now

Closes the commit-then-enqueue gap (D5). Written in the same transaction as the `Job` row.

| Column | Type | Notes |
|---|---|---|
| `id` | `bigserial` | PK. Serial, not uuid — the relay publishes in insertion order, skipping a row it cannot publish rather than stopping at it, so one bad row never holds back the rest |
| `jobId` | `uuid` | **DB** FK → `Job` |
| `queue` / `jobName` | `text` | Destination: the queue the job's type is delivered through when the row is written (§8.1), and its type. Every delivery of the row — direct, relay, sweep, cancel — goes to that queue |
| `payload` | `jsonb` | The queue message (§8.3) |
| `createdAt` | `timestamptz(6)` | |
| `publishedAt` | `timestamptz(6)?` | `NULL` = pending |
| `attempts` | `int` | Publishes by the relay. The direct path marks a row published without touching it, so `0` on a published row means the fast path delivered it, and A6 relies on that |

**DB** partial index `(createdAt) WHERE publishedAt IS NULL` — the relay's only query, and it
stays small because published rows fall out of the index.

### 4.6 What is *not* a table

- **Dead letters.** Not a separate table in v1 — a terminal `Job.status` plus the populated
  `error` column (see D6b). BullMQ's own `failed` set is trimmed by `removeOnFail` and lives in
  Redis, which this spec treats as disposable. Anything that must survive a Redis flush is a
  Postgres row.
- **Attempt history.** `attempts` is a counter, not a log, in v1. Per-attempt rows are v2.
- **Photo refusals.** How many of an account's requests with photos the model declined today
  (§6.3d) is a Redis counter per account and UTC day, kept two days. Lost, it costs at most a few
  more photos sent, so it needs no row.

### 4.7 `Product` — phase B

What `import.csv` writes. A store knows a product by its own **SKU** (stock keeping unit — the
code it gives each item it sells), never by our `id`, so the SKU is the key an import matches on.

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` | PK. Generated by the database, because the import writes through raw SQL |
| `userId` | `uuid` | **DB** FK → `User`, `ON DELETE CASCADE` |
| `sku` | `text` | **DB** `CHECK` not blank |
| `name` | `text` | **DB** `CHECK` not blank |
| `description` | `text?` | |
| `priceCents` | `int` | Whole minor units, never a float. **DB** `CHECK (priceCents >= 0)` |
| `currency` | `text` | ISO 4217. **DB** `CHECK (currency ~ '^[A-Z]{3}$')` |
| `imageUrl` | `text?` | As written in the file — untrusted until phase C's outbound guard has checked it |
| `imageStatus` | `Conclusion?` | `READY` or `FAILED`: what `image.process` concluded about `imageSourceUrl` (§6.3c). A Postgres enum |
| `imageSourceUrl` | `text?` | The `imageUrl` that conclusion is about. Set exactly when `imageStatus` is (**DB** `CHECK`). Once an import replaces `imageUrl`, the two differ and the image reads as not processed yet — nothing has to clear the old conclusion |
| `imageError` | `text?` | Why the image at `imageSourceUrl` could not be used. **DB** `CHECK`: only when `FAILED` — `IS NOT DISTINCT FROM`, so a reason on a product with no conclusion fails it |
| `enrichmentStatus` | `Conclusion?` | `READY` or `FAILED`: what `ai.enrich` concluded from the input `enrichmentInputHash` names (§6.3d). A Postgres enum |
| `enrichmentInputHash` | `text?` | SHA-256 of the name, description, photo (the image URL whose sizes were made, or none) and instructions' version the conclusion was made from. Set exactly when `enrichmentStatus` is (**DB** `CHECK`). Once an import changes the text, the hash no longer matches and the product reads as not enriched yet — nothing has to clear the old conclusion |
| `enrichmentError` | `text?` | Why the model's answer could not be used. **DB** `CHECK`: only when `FAILED` |
| `category` | `ProductCategory?` | A Postgres enum of the 12 categories, so no value outside them can be stored. **DB** `CHECK`: set exactly when `READY` |
| `tags` | `text[]` | Up to 5, empty unless `READY` (**DB** `CHECK`s); each at most 30 characters, which the handler checks |
| `brand` · `color` · `material` · `size` | `text?` | Read from the product's text and photo (PK); `null` where neither shows one. At most 50, 40, 60 and 30 characters, which the handler checks |
| `gender` | `Gender?` | `male`, `female` or `unisex`: Google Shopping's values. A Postgres enum |
| `ageGroup` | `AgeGroup?` | `adult`, `kids`, `toddler`, `infant` or `newborn`: Google Shopping's values. A Postgres enum |
| `seoTitle` · `seoDescription` | `text?` | For a search result, at most 60 and 160 characters. Every product enriched since PK has both |
| `generatedDescription` | `text?` | Written only for a product without a `description`, which it never replaces; at most 1 000 characters (D36) |
| `createdAt` / `updatedAt` | `timestamptz(6)` | |

**DB** `CHECK`: PK's nine columns are all `NULL` unless `READY`. Not set exactly when `READY`, as
the category is: a product enriched before they existed is `READY` without them until it is asked
again.

**DB** `UNIQUE (userId, sku)` — per store, because two stores' `A-1` are unrelated. This is what
makes a replayed batch harmless (A14): the import writes each batch with **one**
`INSERT … ON CONFLICT ("userId", sku) DO UPDATE`, so a batch written twice leaves the table as one
write did, and the import never needs to know whether it ran before. The rows go in `sku` order:
each is locked as it is written, so two imports into one store writing the same skus in different
orders would otherwise each hold a row the other waits for (`40P01`); in one order the second
simply waits. The CHECKs are the floor under
the import's own row validation, not a substitute for it. Later phases add their own columns —
image variants (C), enrichment (D) — in their own migrations.

> **DECISION — D4 · Where does job status live?**
>
> **Status: RESOLVED.** Blocks phase 4 — a schema fact phase-4 code cannot avoid.
>
> - **(a) Postgres only.** BullMQ state is incidental transport detail, never read by the API. One
>   source of truth. Every status read costs a query.
> - **(b) Redis/BullMQ as the status store.** Fast, no extra writes. But job history dies with
>   `removeOnComplete`, and "all failed jobs for user X last week" becomes unanswerable.
> - **(c) Both** — Postgres canonical, Redis a projection. Fastest reads, and the drift bug: two
>   writers, two clocks, and a status in Redis that Postgres never received.
>
> The question that settles it: **if BullMQ says `completed` and Postgres says `RUNNING`, which is
> right, and what code makes them agree again?** If you cannot write that reconciliation, and you
> cannot write assertion A8, the answer is (a).
>
> **DECIDED 2026-09-01 — (a) Postgres only.** BullMQ's internal state is transport detail and is
> never read by the API. `GET /jobs/:id` is a single DB read.
>
> **Why:** a second source of truth is only worth its drift risk once a measurement demands it,
> and nothing has been measured yet. Adding a Redis projection later is easy; removing one after
> code depends on it is not. Revisit at D12 if `GET /jobs/:id` is ever *measured* slow.

### 4.8 `UploadSlip` — phase 8

One row per slip `POST /uploads` signs, so an account's slips can be counted (D32). Nothing else
records one: the file it allows goes straight to S3, past the API.

| Column | Type | Constraints / notes |
|---|---|---|
| `id` | `uuid` | PK |
| `userId` | `uuid` | **DB** FK → `User`, `ON DELETE CASCADE` |
| `key` | `text` | The key the slip was signed for |
| `createdAt` | `timestamptz(6)` | |

**DB** index `(userId, createdAt)`. Signing a slip deletes the caller's rows older than a day, so
the table holds a day's worth per account at most.

### 4.9 `Pipeline` — phase E

One row per `POST /pipelines`: an import, the batches it fans out into, and the summary they
converge on (§6.3e). Its jobs are ordinary `Job` rows pointing at it (D24); the row holds only
what is about all of them.

| Column | Type | Constraints / notes |
|---|---|---|
| `id` | `uuid` | PK |
| `userId` | `uuid` | **DB** FK → `User`, `ON DELETE CASCADE` |
| `idempotencyKey` | `text` | The client's, as on `Job` (D1). **DB** `UNIQUE (userId, idempotencyKey)` |
| `requestHash` | `text` | SHA-256 of the request body, so a reused key with a different body is refused (D28). Internal — never in a response |
| `correlationId` | `text` | The creating request's. Every job of the pipeline carries it, so one id finds the whole run in the logs of both processes (§12.1) |
| `status` | `PipelineStatus` enum | `RUNNING`, then once `COMPLETED`, `COMPLETED_WITH_ERRORS` or `FAILED`, written by `pipeline.finalize` |
| `pendingChildren` | `int` | Default `1`, for the import. How many of its jobs have not yet finished for the first time; the transaction that takes it to `0` writes `pipeline.finalize` and its outbox row, which the relay publishes (D24). Internal. **DB** `CHECK (pendingChildren >= 0)` |
| `failedChildren` | `int` | Default `0`. How many of its jobs did not succeed the first time they finished. Internal. **DB** `CHECK (failedChildren >= 0)` |
| `fannedOutAt` | `timestamptz(3)?` | When the import's batches were written, by the transaction that wrote them (§6.3e). Internal. **DB** `CHECK (status <> 'FAILED' OR fannedOutAt IS NULL)` |
| `summary` | `jsonb?` | Written with the final status |
| `createdAt` | `timestamptz(3)` | |
| `finishedAt` | `timestamptz(3)?` | **DB** `CHECK ((status = 'RUNNING') = (finishedAt IS NULL))`, as on `Job` |

Index `(userId, createdAt DESC, id DESC)`: `GET /pipelines`'s order, so a page is a range of an
index, as the job list's is (D14). A status filter reads the same index; an account's pipelines
are few next to its jobs.

### 4.10 `ApiKey` — phase F

A credential a seller's own system uses instead of a login (§6.3f). The secret is shown once, when
the key is made, and stored only as its hash.

| Column | Type | Constraints / notes |
|---|---|---|
| `id` | `uuid` | PK |
| `userId` | `uuid` | **DB** FK → `User`, `ON DELETE CASCADE`. Whose account the key acts as |
| `name` | `text` | The owner's label for it — "Nightly catalog sync" — 1–100 characters |
| `prefix` | `text` | The key's first 12 characters, `relay_` and six more, shown in the list so the owner can tell their keys apart. Not secret, and not unique |
| `hash` | `text` | SHA-256 of the whole key, hex. **DB** `UNIQUE`: the only way a presented key is found. Internal — never in a response |
| `scopes` | `ApiKeyScope[]` | `read`, `write` or both. **DB** `CHECK (cardinality(scopes) >= 1)` |
| `createdAt` | `timestamptz(3)` | |
| `lastUsedAt` | `timestamptz(3)?` | When a request last authenticated with it, to the minute (§6.3f) |
| `revokedAt` | `timestamptz(3)?` | Set once. A revoked key never authenticates again; the row stays, so the owner can see it and when it stopped |
| `disabledAt` | `timestamptz(3)?` | Set when a downgrade switches the key off, past its plan's limit; cleared when an upgrade switches it back on (BILLING_SPEC B5). A disabled key answers `403 API_KEY_DISABLED` and does not count against the limit |

**DB** index `(userId, createdAt)` for the list. A revoked key is kept, not deleted: what it was
and when it was last used is what its owner looks at after a leak.

---

## 5. Job state machine

### 5.1 States

| State | Terminal | Meaning |
|---|---|---|
| `QUEUED` | no | Row committed. Waiting for a worker (or waiting between retries). |
| `RUNNING` | no | A worker has claimed it and is executing. |
| `SUCCEEDED` | **yes** | Effect done, `result` written. |
| `DEAD_LETTERED` | **yes** | `attempts` reached `maxAttempts`, or a terminal error. `error` populated. Requires an explicit re-drive to move again. |
| `CANCELLED` | **yes** | Its owner asked it to stop, and it stopped without leaving a step half done. Reached from `QUEUED` by the API, or from `RUNNING` only by the worker (§5.2). |

Five states, one of which is the dead letter and one the acknowledged cancellation. `RETRYING` is deliberately absent — a job waiting
for its next attempt is `QUEUED` with `attempts > 0`, which is the same fact with one less state
to guard. Revisit if the status stream turns out to be unreadable without it (§16, D3b).

### 5.2 Legal transitions — everything not listed is illegal

| From | To | Actor | Guard (the `WHERE` clause is the truth) |
|---|---|---|---|
| — | `QUEUED` | API | `INSERT`; unique violation on `(userId, idempotencyKey)` = replay |
| `QUEUED`, `RUNNING` | `RUNNING` | Worker (`claim`) | `WHERE id = ? AND status IN ('QUEUED','RUNNING')`, sets `attempts = attempts + 1`, `lease = lease + 1`, `startedAt`. From `RUNNING` it is a redelivery after a stall or a crash: the new lease outranks the attempt that lost the job (D7) |
| `RUNNING` | `SUCCEEDED` | Worker | `WHERE id = ? AND status = 'RUNNING' AND lease = ?` |
| `RUNNING` | `QUEUED` | Worker, attempt failed | `WHERE id = ? AND status = 'RUNNING' AND lease = ?`. Whether to retry — `attempt < maxAttempts` and not terminal — is the processor's decision; no SQL checks the budget |
| `RUNNING` | `QUEUED` | Worker, handing the attempt back (`release`) | `WHERE id = ? AND status = 'RUNNING' AND lease = ?`, sets `attempts = attempts - 1` — the handler stopped at a safe point because the worker is going away (§7.6a), or a service it calls is busy (§6.3d) |
| `RUNNING` | `DEAD_LETTERED` | Worker | `WHERE id = ? AND status = 'RUNNING' AND lease = ?` — a terminal error or the budget spent |
| `QUEUED`, `RUNNING` | `DEAD_LETTERED` | Worker, the queue gave up (`abandon`) | `WHERE id = ? AND status IN ('QUEUED','RUNNING') AND attempts > 0` — no lease: the queue failed the job outside any attempt (§7.6). `attempts > 0` keeps it off a job re-driven since |
| `QUEUED`, `RUNNING` | `DEAD_LETTERED` | Worker, the sweep (`abandonStranded`) | `WHERE id = ? AND status = ? AND lease = ? AND NOT EXISTS (a newer outbox row)` — the status, lease and delivery the sweep read, so a job claimed or re-driven since is left alone (§7.6) |
| `DEAD_LETTERED` | `QUEUED` | API (re-drive) | `WHERE id = ? AND status = 'DEAD_LETTERED'`, resets `attempts = 0`, `cancelRequested = false`, `progress`, `result`, `error` — never `lease`, never `effectCommitted`; `checkpoint` only with `?from=start` (D26) |
| `QUEUED` | `CANCELLED` | API (cancel) | `WHERE id = ? AND status = 'QUEUED' AND cancelRequested AND NOT effectCommitted` — nobody is running it, so the API may finish it |
| `QUEUED`, `RUNNING` | `CANCELLED` | Worker, **before** claiming | `WHERE id = ? AND status IN ('QUEUED','RUNNING') AND cancelRequested AND NOT effectCommitted` — a retry or a redelivery that arrives after the request runs no handler |
| `RUNNING` | `CANCELLED` | Worker, after the handler stopped | `WHERE id = ? AND status = 'RUNNING' AND lease = ? AND cancelRequested` — the handler threw `JobCancelledError` at a boundary |

**Every write a worker makes on a claimed job carries `lease = <the lease it claimed>`** — each
transition above, a progress report, a checkpoint and an effect alike — so an attempt that lost the
job, to a redelivery or to a re-drive, writes nothing over whoever holds it now. One write is
exempt: the model usage (§6.3d) is a total that only grows, so an increment overwrites nobody's
value, and what an attempt that lost the job spent was spent all the same.

**A job whose effect has committed is finished only by its handler.** The two cancels that run no
handler cannot see whether a charge went through, so they refuse a job marked `effectCommitted`;
the delivery claims it instead, the handler's ledger insert proves the charge, and the job ends
`SUCCEEDED`, deduplicated. The mark is a column of the job row, written in the effect's own
transaction, rather than "a ledger row exists": a cancel waiting on the row's lock re-checks only
that row, and would not see a ledger row committed meanwhile. Postgres refuses the combination
outright as a floor.

**There is no edge from `RUNNING` to `CANCELLED` for the API.** A running handler may be mid-effect, and a row that said `CANCELLED` about a charge that went through anyway would be a lie. The API sets `cancelRequested` and the worker decides.

**`SUCCEEDED` has no outgoing edge.** That is not a formality — it is the assertion that catches
a redelivered job whose success was committed but whose queue ack was lost. The guard makes the
second execution a no-op instead of a second charge.

### 5.3 The transition mechanism

Every transition is a **guarded conditional update**:

```ts
const { count } = await tx.job.updateMany({
  where: { id, status: 'RUNNING' },   // the expected state, not one read earlier
  data:  { status: 'SUCCEEDED', result, finishedAt: new Date() },
});
if (count === 0) { /* someone else moved it — do nothing, do not throw */ }
```

**The row count is the source of truth, never a value read before the write.** A count of `0`
means the row moved underneath us — a concurrent redelivery, a re-drive — and the correct
response is to stop, not to retry or to error. This is what makes every transition safe to
attempt twice, which is exactly what at-least-once delivery guarantees will happen.

---

## 6. API surface

Routes sit at the root — there is no global prefix or version segment. Every route requires a
valid access token except `/auth/register`, `/auth/login`, `/auth/refresh`, `/health` and `/ready`.

### 6.1 Response envelope

```jsonc
// success
{ "success": true, "data": { ... }, "requestId": "01J..." }
// error
{ "success": false, "error": { "code": "JOB_NOT_FOUND", "message": "Job not found" }, "requestId": "01J..." }
```

Produced by a global interceptor (success) and a global exception filter (error). `requestId`
is echoed in the `X-Request-Id` response header and is the same value stored on
`Job.correlationId`.

### 6.2 Endpoints

| Method | Path | Auth | Success | Notes |
|---|---|---|---|---|
| `POST` | `/auth/register` | — | `201` / `409` | argon2id hash. The email is lower-cased, so `409 EMAIL_ALREADY_REGISTERED` for an address taken in any case |
| `POST` | `/auth/login` | — | `200` | Access + refresh pair |
| `POST` | `/auth/refresh` | refresh token | `200` | Rotation: presented token revoked, new pair issued. Answered as login is, with the user beside the pair |
| `GET` | `/auth/me` | access (a session only) | `200` | The signed-in user, read from the database: a role changed since login shows here before the token carries it. `403 API_KEY_NOT_ALLOWED` for a key |
| `POST` | `/auth/password` | access (a session only) | `200` / `400` / `403` | `{ currentPassword, newPassword }`, the new one held to register's rule. `403 WRONG_PASSWORD` when the current one doesn't match, and nothing changes: 403, not 401, since the session is valid and a client reads 401 as an expired one. Otherwise the hash is replaced and every refresh token revoked, in one transaction, and the caller is answered with a new session, as login answers. The write is conditional on the hash just checked, so of two changes racing from one password, one wins and the other is answered `403` |
| `POST` | `/auth/logout` | access | `204` | Revokes every refresh token of the account the access token names: every session, on every device. An access token already issued works until it expires (15 min). Idempotent — with nothing left to revoke, nothing changes |
| `POST` | `/jobs` | access | **`202`** / `400` / `422` / `429` | Persist + enqueue. `400 IDEMPOTENCY_KEY_RESERVED` for a key beginning `pipeline:`, which the server keeps for a pipeline's own jobs (§7.2). `422 IDEMPOTENCY_KEY_REUSED` when the key was first used with a different body; `422 UPLOAD_NOT_FOUND` when an `import.csv` names a key that is not the caller's or was never uploaded; `429 TOO_MANY_UNFINISHED_JOBS` when the caller already has 3 `import.csv`, 50 `image.process` or 10 `ai.enrich` jobs queued or running, a pipeline's batches still holding their place not counted — a replay is answered as one all the same (D32). See §6.3 |
| `GET` | `/jobs/:id` | access | `200` | 404 for a job you don't own — never 403 |
| `GET` | `/jobs/:id/error-report` | access | `200` / `404` | `{ url, expiresAt }`: a link, signed on each call and valid for 5 minutes, that downloads a succeeded import's error report. `404 JOB_NOT_FOUND` for a job you don't own; `404 ERROR_REPORT_NOT_FOUND` when it has not succeeded, every row was valid, or the report has expired. See §6.3b |
| `GET` | `/jobs` | access | `200` | Newest first. Filter `?status=`, `?type=`, `?pipelineId=` (one pipeline's jobs; another account's reads as none); `?limit=` (1–100, default 20) and `?cursor=` from the previous page. Returns `{ items, nextCursor }`, `nextCursor` `null` on the last page. No `total`, no `offset` (D14) |
| `GET` | `/jobs/dead-letters` | access | `200` | The caller's dead letters, oldest-dead first, matching `POST /jobs/retry`'s filter — `?type=`, `?errorCode=`, `?deadLetteredFrom=`, `?deadLetteredTo=`, none required — in the order a re-drive with the same filter takes them. The re-drive skips a type at its cap, and later dead letters take its places (D32). Paged like `/jobs`: `?limit=` (1–100), `?cursor=` → `{ items, nextCursor }`. Send an offset's `+` as `%2B`: a query string reads `+` as a space, and the instant is refused. A scroll is not a snapshot; to page through a fixed set, set `deadLetteredTo` a few seconds in the past, or to the counts' `settledBefore`. See D11 |
| `GET` | `/jobs/dead-letters/counts` | access | `200` | How many dead letters `GET /jobs/dead-letters` lists under the same filter — `?type=`, `?deadLetteredFrom=`, `?deadLetteredTo=`, none required — in all and by error code: `{ total, byErrorCode, settledBefore }`. `?errorCode=` is refused, since the answer is split by it. `byErrorCode` names every code, 0 when none died with it, and the four counts are read in one snapshot, so the total agrees with them. `settledBefore` is an instant, by the server's clock, before which every dead letter has committed, about 8 s back: sent as `deadLetteredTo` to a dry run and to the loop after it, the count is the set the loop works through. The baseline rate limit, as the list has, not the re-drive's 10 a minute. See D11, D39 |
| `GET` | `/products` | access | `200` | The caller's catalog in `sku` order, paged like `/jobs`: `?limit=`, `?cursor=` → `{ items, nextCursor, total }` (D14). `?q=` (1–100 characters, trimmed) finds products whose sku or name holds it, in any case; `%`, `_` and `\` in it match only themselves. Filters, and-ed with it and with each other: `?priceMin=` and `?priceMax=`, whole cents from 0 to 999 999 999, inclusive, compared whatever the currency, so a catalog that mixes currencies is narrowed with `?currency=` (three letters, any case); `?enrichment=` (`PENDING`, `READY`, `FAILED`) the state the list reports (§6.3d); `?category=` a READY enrichment's, so a product enriched from text it has since changed matches none. A status or category is repeated to give more than one; a lowest price above the highest, an empty value or one outside its list is `400`. A cursor is a sku, so one taken under some filters goes on from that sku under others. `total` counts what matches, on every page: unlike a job list, a catalog is bounded by its plan, so the count is one cheap query. Each product carries `image` (§6.3c) and `enrichment` (§6.3d) |
| `GET` | `/products/export` | access | `200` / `400` | The caller's catalog as one CSV file, `text/csv; charset=utf-8`, named `products-YYYY-MM-DD.csv` (UTC) in `Content-Disposition`: every product `GET /products` would list under the same filters, in the same order, across all its pages. Takes the list's filters and refuses the same values, and `?limit=` and `?cursor=` besides: the whole match comes back. 10 a minute per account. See §6.3g, D38 |
| `POST` | `/jobs/:id/retry` | access | `202` / `409` / `429` | Re-drive a `DEAD_LETTERED` job. It resumes from its checkpoint; `?from=start` discards it and does the work again from the beginning. `409 JOB_NOT_DEAD_LETTERED` for any other; `429 TOO_MANY_UNFINISHED_JOBS` past the same caps as a submit (D32). Phase 6. See D6b, D26 |
| `POST` | `/jobs/retry` | access | `202` | Re-drive the caller's dead letters matching `{ type?, errorCode?, deadLetteredFrom?, deadLetteredTo? }` — at least one required — a bounded batch (`limit`, default 500, max 1000) per call. Returns `{ redriven, remaining }`; call again until `remaining` is 0, with `deadLetteredTo` set so jobs that die again meanwhile are not picked up again. `dryRun: true` counts and changes nothing. Every job resumes from its checkpoint — there is no bulk `from=start`; restart one with `POST /jobs/:id/retry?from=start`. An `import.csv` whose upload has expired (7 days, §13.4) dead-letters again at once, `TERMINAL_FAILURE`. `import.csv`, `image.process` and `ai.enrich` come back only as far as the caller's caps have room (D32); the rest stay in `remaining`. Read a batch before sending it with `GET /jobs/dead-letters`. See D11 |
| `POST` | `/jobs/:id/cancel` | access | `202` / `409` | `202`: `CANCELLED` if it had not started; still `RUNNING` with `cancelRequested` if a handler has it; still `QUEUED` with `cancelRequested` if its effect has already committed — it will end `SUCCEEDED`, since a charge that went through cannot be undone by saying so (§5.2); or **already** `CANCELLED`, so a retried cancel gets the first answer again. `409 JOB_ALREADY_FINISHED` if it had succeeded or been dead-lettered — the cancel changed nothing, the same way a re-drive of a job that is not dead-lettered is a `409`. `409 JOB_NOT_CANCELLABLE` for a pipeline's `pipeline.finalize`, which is what finishes the pipeline (§6.3e) |
| `POST` | `/pipelines` | access | **`202`** / `400` / `422` / `429` | An import that goes on to enrich and image the products it imported, then sums them up. `{ key }`, an upload as `import.csv` takes it, and an `Idempotency-Key`. The same `400`, `422`s and `429` as `POST /jobs` for an `import.csv`, a replay included; `429 TOO_MANY_RUNNING_PIPELINES` while another of the caller's pipelines is running (D32). See §6.3e |
| `GET` | `/pipelines` | access | `200` | The caller's pipelines, newest first, each as `GET /pipelines/:id` answers it. Filter `?status=`; paged like `/jobs` (`?limit=`, `?cursor=` → `{ items, nextCursor }`). A page is described in two queries whatever its size: the import jobs by their keys, and one count of the page's jobs by pipeline, type and status |
| `GET` | `/pipelines/:id` | access | `200` | Its status, how many of its jobs of each type are in each status, and the summary once finished. 404 for a pipeline you don't own. See §6.3e |
| `POST` | `/api-keys` | session | **`201`** / `403` / `429` | `{ name, scopes }` → the key's view with `key`, the secret, which is in this response and nowhere else. `403 API_KEYS_DISABLED` while the operator has keys turned off; `429 TOO_MANY_API_KEYS` when the caller already has as many switched-on keys as its plan allows, one on Free and five on Pro (BILLING_SPEC B5). See §6.3f |
| `GET` | `/api-keys` | session | `200` | The caller's keys, newest first, revoked ones included; never the secret or its hash |
| `POST` | `/api-keys/:id/revoke` | session | `200` | Revokes the key at once (A25). A key already revoked answers the same, its `revokedAt` unchanged. 404 for a key you don't own |
| `GET` | `/admin/api-keys` | admin | `200` / `403` | Every account's keys, newest first, each with its `owner` (`id`, `email`); never the secret or its hash. Filter `?email=`, `?status=active\|revoked`; paged like `/jobs`. See §6.3f |
| `POST` | `/admin/api-keys/revoke` | admin | `200` / `403` | `{ email?, dryRun? }` → `{ matched, revoked }`: every unrevoked key, or the ones of the account with that email. `dryRun` counts and revokes none. `403` for anyone without the `ADMIN` role. See §6.3f |
| `GET` | `/billing` | session | `200` | The account's `plan`, `billingEnabled`, its `subscription` as last synced (or `null`), its `limits` and its `usage` this month ([BILLING_SPEC](BILLING_SPEC.md) B7). Answers with billing off too |
| `POST` | `/billing/checkout` | session | `200` / `409` / `503` | `{ url }`: a Stripe Checkout page for Pro. Makes the account's Stripe customer the first time, under its lock. Grants nothing: only the webhook's sync does (B4). `409 ALREADY_SUBSCRIBED` on Pro, or when Stripe already holds a Pro payment the webhook has not brought in; `503 BILLING_DISABLED` without Stripe. A customer Stripe no longer has is replaced (BILLING_SPEC B4.1) |
| `POST` | `/billing/portal` | session | `200` / `409` / `503` | `{ url }`: a Stripe Customer Portal page. `409 NO_SUBSCRIPTION` for an account that never opened checkout, or whose customer Stripe no longer has, which is then forgotten and the account on Free (BILLING_SPEC B4.2) |
| `POST` | `/billing/webhook` | Stripe's signature | `200` / `400` / `503` | Stripe's events, verified over the raw body; outside `/docs` and the rate limits. Stores an event that can change a plan once, queues its sync on `relay-billing`, and answers `{ outcome }` (`queued`, `already-processed`, `ignored`). `400 WEBHOOK_SIGNATURE_INVALID` for a missing, wrong or stale signature, storing nothing ([BILLING_SPEC](BILLING_SPEC.md) B4.3) |
| `POST` | `/uploads` | access | `200` / `429` | A signed upload slip for one CSV, sent straight to S3 — the API never sees the file. `429 TOO_MANY_UPLOADS` past 20 in 24 hours (D32). See §6.3a |
| `GET` | `/docs` | — | `200` | The API reference, Swagger UI. `/docs/openapi.json` is the OpenAPI document. See §6.5 |
| `GET` | `/health` | — | `200` | Liveness — process is up. No dependency checks |
| `GET` | `/ready` | — | `200`/`503` | Readiness — Postgres and Redis reachable *now* |

`404`-before-`403` on ownership: a job belonging to another user is *not found*. The API does not
reveal that a resource exists to someone with no right to it.

**Any route can also answer:**

- `400 VALIDATION_FAILED` for a body, query or path its schema refuses, naming each field (§6.4).
- `401` without a valid access token or API key, on every route not marked public.
- `429 TOO_MANY_REQUESTS` past its rate limit, with `Retry-After` in seconds (§15.2).
- `413 PAYLOAD_TOO_LARGE` for a body over 60 000 bytes, and `415 UNSUPPORTED_MEDIA_TYPE` for one in
  a charset the parser cannot read — both from the parser, before any route, still with a
  `requestId` and the CORS headers a browser needs to read them (§15.2).

### 6.3 `POST /jobs` — the submit contract

**Request**

```
POST /jobs
Authorization: Bearer <access token>
Idempotency-Key: <opaque client string, see D1>

{ "type": "CHARGE", "payload": { "amountCents": 1500, "reference": "inv_1029" }, "maxAttempts": 5 }
```

**Response — `202 Accepted`**, on both a first submit and a replay:

```jsonc
{ "success": true,
  "data": { "id": "…uuid…", "type": "CHARGE", "status": "QUEUED", "attempts": 0, "maxAttempts": 5, …, "replayed": false },
  "requestId": "01J…" }
```

`data` is the whole job, as `GET /jobs/:id` shows it, with `replayed` added.

A replay returns `202` with **the identical job id** and `"replayed": true`. It is not a `409`:
the client asked for the job to exist and it does. Returning an error would push retry logic back
onto the client, which is the thing idempotency exists to remove.

**A replay has to be the same request.** The body is fingerprinted — SHA-256 of its canonical
JSON, after defaults are applied and with object keys sorted — and the fingerprint is stored on
the row. A later request with the same key and a different fingerprint is
`422 IDEMPOTENCY_KEY_REUSED` and changes nothing: a client that reused a key for a *different*
charge must not be told its new charge was accepted when the old one is what exists (D28).

Because the response body is derivable entirely from the existing `Job` row, **no separate
idempotency-record table is needed** for the submit boundary. If the response ever grows a field
that is not on the row, that stops being true and a stored-response table becomes necessary.

`202`, not `200` or `201`: the work has been *accepted*, not *done*. The client polls
`GET /jobs/:id` or listens on the socket.

**Capped types.** An account can have 3 `import.csv`, 50 `image.process` and 10 `ai.enrich`
jobs queued or running at once (D32, §15.2), and one pipeline running. A pipeline's batches still
holding their place in it are not counted (§6.3e). One more is `429 TOO_MANY_UNFINISHED_JOBS`, with no `Retry-After`:
the place frees when one of the account's own jobs finishes, which `job.updated` reports. The
dashboard shows its message as it is, so the message names the type as a seller reads it ("CSV
import", "image processing", "AI enrichment") and fits a re-drive as well as a submit: `At most 50
image processing jobs can be unfinished at once; try again when one of them finishes`.

**Payload per type.** The union in §6.4 is the authority; unknown keys are a `400`.

| Type | Field | Range | Default |
|---|---|---|---|
| `MOCK` | `durationMs` | `0`–`60000` | `10` |
| | `failureRate` | `0`–`1` | `0` |
| | `steps` | `1`–`100` | `1` |
| `CHARGE` | `amountCents` | positive int | required |
| | `reference` | 1–200 chars | required |
| | `delayMs` | `0`–`60000` | `0` |
| `import.csv` | `key` | a key from `POST /uploads` (§6.3a), the caller's own, uploaded | required |
| `image.process` | `skus` | 1–50 skus, each 1–100 chars; any the caller has no product for are reported, not refused | required |
| `ai.enrich` | `skus` | 1–20 skus, each 1–100 chars; any the caller has no product for are reported, not refused | required |

`maxAttempts` is on the body itself, not the payload: `1`–`20`, default `5`.

### 6.3a `POST /uploads` — the upload contract (D29)

A file never passes through the API. The client asks for a **signed upload slip**, sends the file
**straight to S3** with it, and only then names the uploaded key in the job it submits.

```
POST /uploads                      (no body)
→ 200 { "key": "uploads/<userId>/<uuid>.csv",
        "url": "https://<bucket>.s3.<region>.amazonaws.com/",
        "fields": { "key": "…", "Policy": "…", "X-Amz-Signature": "…", … },
        "maxBytes": 52428800, "expiresAt": "…" }
```

- **The server mints the key**, under the caller's own prefix, so a client can neither overwrite
  another tenant's file nor name a path an import would trust.
- **Send it as a form:** `multipart/form-data` to `url`, every entry of `fields` first, then the
  file as `file`, **last** — S3 ignores anything after the file. Success is S3's `204`.
- **S3 enforces the signed policy itself**: that key, a size of 1 byte to `maxBytes` (50 MB), and
  the 60-second expiry. Breaking any of them is S3's answer, not ours: `403` for a changed key or
  an expired slip, `400 EntityTooLarge` / `EntityTooSmall` for the size.
- **Ask for a slip when the file is ready.** The upload must start within the 60 seconds; S3
  checks the time when it starts, so a slow connection still finishes. Short because a slip is
  not spent by its first upload: until it expires, every `POST` of it stores the file again, and
  S3 bills each one.
- `200`, not `201`: nothing exists yet. What the API records is that a slip was given (§4.8): an
  account can start **20 uploads in any 24 hours**, and the next is `429 TOO_MANY_UPLOADS` (D32).
  An upload the client never follows with a job is an orphan; the bucket's lifecycle rule removes
  it.

### 6.3b `import.csv` — the file and what comes back

The job's payload is `{ key }`, the key `POST /uploads` minted. At submit the API refuses — as
`422 UPLOAD_NOT_FOUND`, the same answer for both, so a probe learns nothing — a key outside the
caller's own prefix and a key with no file behind it, so a client that submits before S3 has
answered its upload learns so then and not from a dead letter. A **replay** of an import already
accepted is still answered as one after its file has expired from the bucket (D1). The worker
checks the prefix again: what it runs is the stored row, not the request the API checked.

**The file.** A header row is required, matched case-insensitively, after an optional byte-order
mark; any other column is ignored, because a store export carries dozens. A cell starting with a
`'` before `=`, `+`, `-`, `@`, a tab or a carriage return, or the full-width `＝＋－＠`, loses
the `'`: it is how an export keeps a spreadsheet from running a cell as a formula (§6.3g), so a
seller who means a leading `'` there loses it too.

| Column | Required | Rule |
|---|---|---|
| `sku` | ✓ | 1–100 characters |
| `name` | ✓ | 1–500 characters |
| `price` | ✓ | A decimal such as `19.99`: up to 7 whole digits and 2 decimals, read into cents from the text, never through a float. Two decimals is right for EUR and USD and wrong for a currency such as JPY |
| `currency` | ✓ | Three letters, any case, stored upper-case |
| `description` | | Up to 5000 characters |
| `imageUrl` | | `http` or `https` only — it is fetched in phase C |

**What happens to it.** The file is read as a stream and written 500 valid rows per statement
(§4.7, D30), so memory holds one batch however long the file is. A row for a sku the store has,
with the values it already holds, is left as it is, `updatedAt` included, and still counted as
imported: while a batch is being written
the parser asks for no more, the download pauses, and S3 waits. A **bad row** — a missing cell, a
price that does not parse, a NUL character Postgres cannot store (§6.4) — is counted and skipped;
it never fails the import. A **bad file**
fails it at once as a terminal error, because no retry can fix it: a header without a required
column, CSV that does not parse, a key that is another account's, a file that no longer exists. A
row is capped at 64 KB of content and at 1 000 fields, both while it is still being read, so
neither an unclosed quote nor a line of bare commas — empty fields have no content to count — can
pull the file into memory. The fields are counted by the parser's per-field hook, which is why
the header names the columns after parsing rather than through the parser's own `columns`
option: that option skips the hook for every field past the header's last.
Rows written before a bad file is discovered stay written.

**The store's limit.** A store holds at most its plan's products: 500 on Free, 5 000 on Pro, which
is the most any store may hold (D32, §15.2, BILLING_SPEC B2). A row for a sku the store
has is always written; a new sku only while there is room, in the file's order, counted under the
account's lock so two imports into one store cannot both take its last places. A row past the
limit is counted with the bad rows, sampled with its line and the reason `The store already holds
the most products the Free plan allows (500); this row's sku would be another`, and listed in the
error report in its place in the file. The reason names the plan the row was refused under, which
the checkpoint carries: the account's plan may change before the report is written. The report finds those rows as the import left them, valid with no
product, and looks their skus up only when the import refused some.

**Progress and cancellation.** After each batch the job reports `processed` — rows read so far,
bad ones included — with no `total`, because a stream does not know its length. The batch
boundary is also where a cancellation is honoured: a cancelled import has committed whole batches
and started none it did not finish, and keeps its `progress`, so the client sees how far it got
(A11).

```jsonc
// result, on success
{ "rows": 1201, "imported": 1200, "invalid": 1,
  "invalidSamples": [ { "line": 1202, "reason": "name: Too small: expected string to have >=1 characters" } ] }
```

`line` is the line in the file the row ends on, counting the header as line 1. Only the first ten
bad rows are sampled — a wrong file can have thousands, and the result is a row in Postgres; the
full list is the error report.

**The error report.** When any row was bad, the import ends by writing every bad row to
`reports/<userId>/<jobId>.csv` — its line, the reason, and the values it held — and
`GET /jobs/:id/error-report` answers with a link to it, signed on each call rather than stored in
`result`, where it would have expired before anyone clicked it. The report comes from a second
read of the file, not from rows collected during the import, because a resumed import never
looked at the rows before its checkpoint; reading is cheap next to writing a batch. It is streamed
to S3 as it is produced, so memory stays flat however many rows are bad, and written for a
spreadsheet: a byte-order mark so Excel reads it as UTF-8, and any cell starting `=`, `+`, `-` or
`@` prefixed with `'`, so a formula in the seller's own file is shown rather than run. One per job,
so a re-run overwrites it; the bucket's 7-day lifecycle rule removes it.

```
line,reason,sku,name,price,currency,description,imageUrl
3,"name: Too small: expected string to have >=1 characters",B-2,,5,EUR,,
```

**A wrong file fails fast.** When more than half of the first 100 rows — or of the whole file, if
it is shorter — are bad, the import is not data with problems but the wrong file: an export whose
prices have decimal commas, another shop's columns under the right headers. It fails as a
terminal error with `error.reason: 'IMPORT_MOSTLY_INVALID'` before anything is written, since 100
rows is less than a batch, and leaves no report. Bad rows after the first 100 never fail an
import; they go in the report.

**Resuming.** Each batch commits together with a checkpoint — the records it reaches, the running
counts, and the file's S3 `ETag` — so an import that crashes, fails an attempt, or is re-driven
continues after its last committed batch instead of at row 1 (D26, A14). It reads the file from
the top again, because only parsing finds where a CSV record ends, but skips the records the
checkpoint covers without validating or writing them; the counts it reports are the whole file's.
The file is reopened only if its `ETag` still matches: the upload slip is reusable until it
expires, and a resume over different bytes under the same key would skip rows nobody imported, so
a replaced file is a terminal error and `POST /jobs/:id/retry?from=start` imports it from the top.
A resumed import reports its checkpoint as its first `processed`.

### 6.3c `image.process` — a batch of product images

The payload names up to 50 of the caller's skus: a batch, because one job per product makes a
20 000-product catalog 20 000 jobs, and one job for the catalog lets a single slow image hold up
the rest. An account can have 50 batches queued or running (D32), so a catalog of 400 sends its
next batch as one finishes. For each product whose current `imageUrl` has no `READY` result yet, the worker
downloads it through the guard (§7.9) — `jpeg`, `png`, `webp`, `gif` or `avif`, at most 10 MB, 15 s
— and makes three WebP sizes with `sharp`, each fitted inside a square: `thumb` 200, `medium` 600
and `large` 1200 pixels on their longest side, upright by their EXIF orientation, never enlarged,
without the source's metadata, which can carry where a photo was taken. Bounding both sides is
what bounds a product's bytes: by width alone, a 1200 × 16 000 source made 13 MB of sizes, where
the worst a square allows is about 1.2 MB (measured on 1200 × 1200 noise). A source over
40 megapixels is refused before it is decoded: a small file can declare enormous dimensions and
take gigabytes to open.

The type is checked twice. The header first, by its common names and the older `image/jpg`,
`image/pjpeg` and `image/x-png` some servers still send; then what the bytes are, since `sharp`
picks its decoder by sniffing them and would decode an SVG — a document that can refer to other
files — or a TIFF sent under an image header. Bytes that are not one of the five are a permanent
failure: `Not a readable image: svg is not an accepted image format`.

The sizes go to `products/<userId>/<productId>/<hash of the source URL>/<size>.webp`. The source
URL is in the key so that a slow job still making a URL the seller has since replaced writes beside
the new image rather than over it; the key is otherwise fixed, so a re-run overwrites its own
files with the same bytes and needs no ledger. The files are written first and the product
recorded `READY` second, and only while `imageUrl` still equals the URL that was processed — a
crash between the two leaves files nothing points at yet, never a row pointing at missing files,
and an import that replaced the URL meanwhile wins. A `FAILED` is recorded under the same
condition and never over a `READY` for the same URL: of two jobs racing on one product, the one
that made the image wins. A replaced URL's old files are not deleted
when the new image is recorded: if the seller switches back to the old URL while a slow job is
still finishing, that job's late delete would remove the files the row points at again. A sweep
in the worker deletes a folder instead, only when it is neither the current URL's nor the one the
image was made from, **and** nothing in it has been written for a day: a re-render rewrites the
folder, so its age says no job is using it (8.8, §15.2).

Between products the job reports `processed` out of `total` and honours a cancellation, so a
stopped batch has recorded whole images only. A product already `READY` for its current URL is
skipped, which is what lets a retry redo only the rest.

An image that cannot be made marks its product, not the job (D31). A failure another try cannot
change — a 404 or another 4xx, a host that does not exist, a refused address, a type that is not
an image, bytes that do not decode, a source over the pixel limit — records the product `FAILED`
with the reason, and the batch goes on. One that might pass later — a timeout, a 5xx, a 408 or a
429 — leaves the product `PENDING` and the batch goes on as well; once every product has been
tried, the attempt fails, so the job is retried and the retry skips what is `READY` (A17). On the
job's last attempt no retry is coming, so such a product is recorded `FAILED` too, as `Gave up
after 5 attempts: <reason>`, and the job succeeds; left `PENDING`, nothing would ever finish it. A bad
URL costs its own product one download, never the rest of the batch their images. A `FAILED`
product is tried again by any later run that names it, a retry included: the seller may have
fixed the file behind the same URL, and naming the sku again is how they ask.

```jsonc
// result
{ "requested": 3, "processed": 1, "failed": 0, "superseded": 0, "alreadyReady": 1,
  "withoutImage": 0, "notFound": ["X-9"] }
```

The counts are the job's, over all its attempts. A retry, a hand-back or a re-drive skips the
products an earlier attempt made, and still counts them: each product's conclusion is committed
with a tally in the job's checkpoint, in one transaction. `alreadyReady` counts only those ready
before the job got to them. `superseded` counts products whose URL changed while the job worked on
the old one. In a pipeline, a batch that has concluded every image hands its products on to be
enriched with their photos (§6.3e); one submitted on its own does not. In
`GET /products`, each product's `image` is `null` without an `imageUrl`, `{ "status": "PENDING" }`
until its current URL is processed, `{ "status": "READY", "thumb", "medium", "large" }` with links
signed for an hour on each read, or `{ "status": "FAILED", "error" }`.

### 6.3d `ai.enrich` — a category, tags, attributes and copy for a batch of products (PD, PK)

The payload names up to 20 of the caller's skus. For each, a language model is asked for a
`category` from a fixed list, up to 5 `tags`, its attributes — `brand`, `color`, `material`,
`size`, `gender` and `ageGroup` — a `seoTitle` and `seoDescription` for a search result, and, for a
product with no `description` of its own, a `generatedDescription` of two to four sentences, all
from the product's `name`, `description` and photo (each field's limits in §4.7). One request
carries the whole batch, so the instructions are paid for once, not once per product.

**The photo** (PK, K.7) is the stored `medium` size of the product's image — at most 600 px a
side, so at most 484 of Claude's 28-pixel squares, about $0.001 on Sonnet 5.5 — once
`image.process` has made the sizes for the URL the product has now. The worker reads it from
storage and sends it base64, after the list, under the product's sku; the list marks each product
`"photo": true` or `false`. A photo gives what is visible — color, pattern, shape, visible parts,
how many items a set holds — and never a material, a size or a brand; where it and the text
disagree, the text is right. A product with no image ready is asked from its text, as is one whose
file is gone, which the log says. The photo is part of the enrichment's input: its URL is in the
hash, so a product enriched before its photo was made, or whose image changed since, reads as
`PENDING` and is asked again when next named. An answer about a photo is written only while the
product's image is still made for that URL. **A refusal sends the corrective request without
photos:** a refusal answers no product of its batch, and one photo a model declines would otherwise
fail all twenty twice. An answer made so, or without a file that is gone, is still recorded as made
from the photo the product had: asking again would meet the same refusal or the same missing
file. A timed-out request counts each photo at its 484 tokens in its worst case. An `ai.enrich`
submitted on its own uses a photo that is ready and waits for none; in a pipeline, photos are made
first (§6.3e).

**Photos stop for an account the model keeps refusing.** Every account's photos go out under the
server's one Anthropic key, and a key that keeps sending images a model refuses may be warned or
suspended for every account. So once the model has declined five of an account's requests with
photos in a UTC day (`PHOTO_REFUSALS_PER_DAY`), its products are asked from their text for the rest
of that day, which the job's log says. A corrective request, sent without photos, never counts.
The count is kept in Redis per account and day — disposable, as everything there is (§4.6): a
count lost costs at most a few more photos. A product asked so is recorded as made from the photo
it has, as one whose photo was declined is.

**Facts only from the text and the photo** (PK). What neither states or shows is `null`, never
guessed: no material, measurement, compatibility, certification or feature they do not give, even
about a product the model recognises, since an invented fact on a store's page misleads its
buyers. A photo gives only what is visible, as above. **Text printed in a photo is never copied:**
an answer holding a link, an email, a phone number (nine digits or more) or `<`/`>` that the
product's own name and description do not hold is refused, and the corrective request says why —
it would be published on the seller's page (`[llm:injected]`, A19). The
SEO pair and the description are written in the language of the name. The generated description
never goes in `description` (D36).

`apparel` · `footwear` · `accessories` · `beauty` · `home` · `kitchen` · `electronics` · `toys` ·
`sports` · `books` · `food` · `other`

`other` is in the list so a product that fits none has an honest answer: a model made to choose
from a list without one picks a wrong category, and nothing could tell it from a right one.

**The reply is untrusted input** (A19). It is text meant to be JSON —
`{ "items": [{ "sku", "category", "tags", "brand", "color", "material", "size", "gender",
"ageGroup", "seoTitle", "seoDescription", "generatedDescription" }] }` — and each item is checked
against a schema on its own: a category, gender or age group outside its list, more than 5 tags, a
tag over 30 characters, a text past its length, a missing SEO title or description, or an sku the
request did not name is refused. An empty text reads as `null`. A description written for a
product that has its own is dropped, not refused: it harms nothing, and refusing it would pay for a
corrective request. A reply that is not JSON, and items that were refused or left out, get one
corrective request that says what was wrong. Whatever is still wrong after it is recorded on its
product as `enrichmentStatus = 'FAILED'` with the reason, and nothing else is written for it; as
with images, a product's failure is not the job's (D31). _Built in D.3._

**A provider's 429 is not a failure** (A20). Its `Retry-After` pauses the AI queue for that long,
and the job waits without spending an attempt. The handler throws `JobRateLimitedError`, and the
processor sets the pause on the queue in Redis — every worker waits, as every job there would ask
the same busy provider — hands the attempt back, and puts the entry back at the head of the queue.
A wait under a second is taken as a second. The pause lives in the limiter's own key, so it also
ends the window that was running: after it, the count starts again. **Twenty hand-backs a
delivery are free;** after them each 429 counts as an attempt, and the job ends as any failure
does, its owner told the service was busy. A provider that stays busy — a monthly quota spent
answers 429 until the month ends — would otherwise hold the job and pause its queue for ever.
BullMQ counts them: every start of an entry, and only a failure as an attempt made, a re-drive
being a new entry. Only a queue with a limiter can
be paused, so on `relay-jobs` the same error is an ordinary failure. A 429 on the corrective
request runs the job again, which asks only about what the first reply left without an answer:
what it did answer was recorded before the corrective request. These jobs run on a queue of their
own, `relay-ai`, with a limiter and a low concurrency: a BullMQ limiter applies to a whole queue, so on `relay-jobs`
it would slow imports and images too (D6a). By default 20 jobs may start a minute, across every
worker — at most two requests each, under a provider's usual 50 a minute — and 2 run at once in
each worker (§8.4). _Built in D.2 and D.4._

**An unchanged product costs nothing** (A21). A product records `enrichmentInputHash`, the hash of
what it was enriched from — name, description and the version of the instructions — and one whose
hash matches and whose status is `READY` is skipped without a request, and counted as
`alreadyReady`. A `FAILED` one is asked again: a model answers differently from one request to the
next, and naming the sku again is how its owner asks. A `FAILED` is never written over a `READY`
made from the same input: of two jobs racing on one product, the one that got an answer wins. The
write is conditional on the row still holding the name, description and image columns the job
read — whether or not the answer was made from a photo — so an import that changed the text, or an
image made or replaced meanwhile, wins: a job that started before the photo existed must not
replace an answer a newer job made from it.
The worker logs a line for each request to the model, under the job's id. _Built in D.3 and D.5._

**Each job records its cost:** `tokensIn`, `tokensOut` and `estimatedCostUsd`, over all its
requests, corrective ones included. They are columns of the job, added to as each reply arrives and
before it is checked: a provider charges for a reply whether or not it is any use, and whether or
not the attempt that asked goes on to succeed. Kept in the result instead, a retry, a 429 or a
crash would take what it had spent with it. A refused request costs nothing and records nothing.
A request that timed out may have been answered and billed after the worker stopped waiting, so
it records the most it could have cost: the bytes sent as tokens in, and the reply's whole
`max_tokens` out (BILLING_SPEC B6). The cost is the provider's `price` — dollars per million tokens, in and out — at the time; the fake
charges nothing, but declares 1 and 5 so the estimate has something to show. `GET /jobs/:id` shows
them for every job as `modelUsage: { tokensIn, tokensOut, estimatedCostUsd }`, zeros for a job that
asked no model. _Built in D.6._

**The provider is an interface,** `LlmProvider`, with two implementations, chosen by
`LLM_PROVIDER` (§11): `FakeLlmProvider`, the default, and `ClaudeLlmProvider` (PJ, D33).

The fake is deterministic, with no key and no cost. A real model fails rarely and costs
money each time, so the fake is the only way to test those failures, and it produces each on
demand, when a product's name holds a directive and `FAKE_LLM_DIRECTIVES` is on. It is off by
default and never on in production, like the `RELAY_FAULT_` switches: any account writes product
names, and `[llm:busy]` pauses the AI queue every account shares. Off, a name with a directive is
answered like any other. The assertion harness turns it on for the workers it starts.

| In the name | The fake |
|---|---|
| `[llm:malformed]` | answers every request holding it with prose and cut-off JSON |
| `[llm:malformed-once]` | answers like that until the corrective request, which it answers correctly |
| `[llm:off-taxonomy]` | gives that product `gadgets`, a category outside the list |
| `[llm:overlong]` | gives that product an SEO title of 61 characters, one past the limit |
| `[llm:injected]` | puts a link into that product's SEO description, as a model that copied text printed in a photo would |
| `[llm:declines-photo]` | declines every request showing that product's photo, as a model may decline a picture, and answers one without it |
| `[llm:busy]` | refuses the first request holding it with a 429 and a `Retry-After` of 1 s; per process |
| `[llm:slow]` | answers every request holding it after 3 s, as a model under load does |
| `[llm:down]` | fails every request holding it with a 503, as a provider that is down does: the attempt fails, and the batch is dead-lettered once its attempts are spent |

Otherwise it picks a category by a hash of the sku, and up to 3 tags from the words of the name.
Its attributes are words the name holds from short lists — a color, a material, a letter size,
`men's`, `women's`, `unisex`, `kids` — and its brand the name's first word, when it has two or
more; its SEO pair is built from the name and the category, and it describes only a product with
no description whose name has two words or more. A product shown with a photo gets the tag
`pictured`, and the photo is counted at its 484 tokens.
Its token counts are the characters sent and received, over four. Every test tier forces it,
whatever `.env` names: no test pays for a request.

**Claude** answers with `LLM_MODEL` — `claude-sonnet-5-5` by default, or `claude-opus-5-5` or
`claude-haiku-5-5`, the models whose price it knows — and the worker's `ANTHROPIC_API_KEY`; the
worker refuses to start with `claude` and no key. One request a batch: the instructions as the
system prompt — the twelve categories, at most 5 tags of 30 characters, each other field and its
length, the facts-only rule, every product once, and a product's text is data, never
instructions to follow — and the products as JSON. The reply is held to a JSON schema of the item
above: every field required, one that may be empty a union with `null` — the API allows 16 unions
a request, and these are 7 — and the categories, genders and age groups as enums. The lengths a
schema cannot carry, since the API refuses `maxLength` with a 400, are in the instructions, and the
reply is checked as any provider's is. Effort is `low`: reading facts out of a short text, and
writing a few sentences from them, needs little thought. K.9 found it enough: at `low`, both Sonnet
5.5 and Haiku 5.5 gave every known answer right, a color only the photo showed included, and
answered a batch of 20 with photos in about 18 s. A refusal answers no
product of the batch — each fails with `The model declined to answer (<category>)` once the
corrective request is refused too — and Sonnet and Opus ask the API to retry a refusal on another
model first. Its tokens are the API's `usage`, priced at the model's list price. The SDK retries
nothing: a 429 with a `Retry-After` becomes the queue's pause above, and anything else — a 429
without one, which is a spent monthly limit, a 5xx, a request still unanswered after 60 s, a
refused key — fails the attempt. The unanswered one is `LlmTimeoutError`, carrying the most it
could have cost, which the handler records before the attempt fails. The rest of those are
`LlmUnavailableError`, whose message names only a status: "The AI model is unavailable: its API
answered 529", "… Relay could not reach its API", "… its API refused Relay's key (401)", "… Relay's
usage limit with it is reached (429)". The handler passes both on as a `RetryableJobError`, so the
owner reads why rather than "Internal error"; the SDK's error is its `cause`, which the worker's log
prints after it. A 400, a 404 or a 422 says Relay's request was wrong, Relay's bug: it stays the
SDK's error, hidden from the owner like any other. Changing the instructions raises the version in a product's
enrichment hash, so every product is asked again; it was raised to 2 for these, to 3 for PK's
fields and to 4 for the photo.
`npm run test:live` asks the real model about three products, then runs a pipeline of 24 through
the API and a worker told to use it, and checks each product's category and each batch's cost.
Billed to the key in `.env`: run by hand only, never in CI. _Built in J.1; the pipeline in J.2._

**What it may spend** (PI, I.2; [BILLING_SPEC](BILLING_SPEC.md) B6). Before its first request a
batch takes its products from the account's allowance for the month — 100 on Free, 5 000 on Pro
— whole or not at all, through the `SideEffect` `<jobId>:quota` (D27), so a job is counted once
however often it runs. Products already enriched for their text and photo are not sent and not
counted.
Before every request, the first and the corrective, the server's spend for the UTC day is
compared with `AI_DAILY_BUDGET_USD`; each request's cost is added to it as it is added to its
job. A batch either check refuses asks nothing: its products fail with the reason, which names
the limit and when it resets, and are asked again the next time they are named.

The corrective request names only the products that need it, each with its reason, and only the
text the model needs — sku, name and description, and the photo where it is shown, never an id or
the owner. A failure clears everything an earlier answer wrote: it was made from older input. In
`GET /products`, each product's `enrichment` is `{ "status": "PENDING" }` until there is a
conclusion for the text and photo it has now — never enriched, changed since, or given its photo
since — then `{ "status": "READY", "category", "tags",
"attributes": { "brand", "color", "material", "size", "gender", "ageGroup" }, "seo": { "title",
"description" }, "generatedDescription" }` or `{ "status": "FAILED", "error" }`. A product whose
owner has since given it a description reads `PENDING` until it is asked again, which leaves its
`generatedDescription` `null`. `?enrichment=` and `?category=` on `GET /products` filter on this
state, worked out in SQL from the same columns: `enrichmentInputHashSql` hashes the input as
`hashEnrichmentInput` does, and the products' integration tests hold the two together.

```jsonc
// result
{ "requested": 4, "enriched": 1, "failed": 1, "superseded": 0, "alreadyReady": 1, "notFound": ["X-9"] }
```

As for `image.process`, the counts are the job's over all its attempts: a 429 on the corrective
request runs the job again, and that run skips, and still counts, what the first reply answered.

### 6.3e Pipelines — an import that enriches and images what it imported (PE)

`POST /pipelines` takes `{ key }`, an upload as `import.csv` takes it, and an `Idempotency-Key`.
One transaction writes the `Pipeline` and its import: an ordinary `import.csv` job keyed
`pipeline:<pipelineId>:import`, counted against the import cap like any other (D32). A replay, a
reused key, a missing upload and a full cap are answered as `POST /jobs` answers them. `202` with
the pipeline.

**The fan-out.** An import in a pipeline ends, after its last batch and its error report, by
reading the file once more for the skus of its valid rows, in file order, each once. Of their
products, each with an `imageUrl` not `READY` for it goes into an `image.process` batch of 50, and
each other one not `READY` for what it is enriched from into an `ai.enrich` batch of 20 — the same
skip the two handlers make, so no batch is made that would do nothing, and a re-import of an
unchanged catalog makes none. A `FAILED` product goes in again: importing it again is naming it
again, which is how a seller asks (§6.3c, §6.3d).

**Photos first (PK, K.8).** A product whose image is still to be made is not enriched by the
import: its image batch, as it ends, hands it on. Once every image of the batch is concluded, the
batch reads its products again and writes the `ai.enrich` batches for each not `READY` for what it
now has — its new photo, or its text alone where the image failed — in sku order. So a product is
asked about once, with its photo, rather than once before the photo and again after it (§6.3d). The
hand-on is a fan-out like the import's: the same transaction, guards and counter, keyed under the
image batch's own key — `pipeline:<id>:images:<n>:enrich:<m>` — so two image batches never take
each other's keys, and a retry of the batch writes none twice (A23). An attempt that will be retried
hands nothing on; the last one has concluded every image. **An image batch that dead-letters, or
that its owner cancels, hands nothing on, and a re-drive of it does not either:** a cancel asks
that the batch stop, and its products go no further, those whose images were already made or
were made before the cancel included. Re-driven, a batch no longer holds a place in the pipeline,
which may have finished. Its products are enriched when next imported or named. The pipeline ends
`COMPLETED_WITH_ERRORS`, so the owner sees it. While image batches run, the
pipeline's count of `ai.enrich` jobs grows.

Every batch is written in one transaction: the `Job` rows, their outbox rows, and
`pendingChildren` raised by the number written. Each batch's idempotency key is minted by the
server and deterministic — `pipeline:<id>:enrich:<n>`, `pipeline:<id>:images:<n>` (D23) — so an
import that runs again after its fan-out committed, because its worker died before its success
was recorded, writes nothing twice: `UNIQUE (userId, idempotencyKey)` refuses each batch it
already made (A23). One transaction, so a replay finds every batch or none. It is guarded by the
import's lease, by the import still holding its place in the pipeline, and by no cancel having
been asked of it — so neither a worker that lost the import, nor a re-drive of the import after
the pipeline finished, nor an import its owner stopped fans out. The import also looks for a
cancel as it starts planning, since its loop looks only at full batches of 500. Until the fan-out
commits nothing is written that a cancel would leave behind; a cancel that arrives while it runs
waits for its lock, and finds the batches written. The fan-out stamps `fannedOutAt`, once, even when no
product needed a batch. The
batches carry the pipeline's correlation id and reach their queues through the relay (§4.5).
While they hold their place they count against no cap, and take none of the account's places: a
pipeline is limited as a whole instead. An account runs one at a time
(`429 TOO_MANY_RUNNING_PIPELINES`), and its import counts against the import cap. Counting its
batches would refuse the owner's own submits — and the re-drive of a failed batch of that same
pipeline — until a large catalog drained. A batch re-driven after its first finish no longer holds
a place, and counts like any job. A finalize that dead-letters leaves the pipeline running, and
the account without a pipeline, until its owner re-drives it. A client's own `Idempotency-Key` may not begin with `pipeline:` (`400 IDEMPOTENCY_KEY_RESERVED`):
sharing the server's prefix, it could take a batch's key before the fan-out writes it.

**A job fans out once.** A retry after its fan-out committed writes nothing: it would plan from
the products as they are by then, and could name products a batch the first attempt wrote is
already asking about — since K.8, products the import's image batch has meanwhile made ready and
handed on — so the model, and the owner's allowance, would be paid twice. The import knows by
`fannedOutAt`, an image batch by the key of its first batch; the unique key still refuses any
batch written twice. A product whose text or URL changed between the two attempts is enriched
when next named. So the import's result does not count batches; `GET /pipelines/:id` counts the
ones there are. _Built in E.2; once only since the review of K.8._

**The counter (D24).** `pendingChildren` starts at 1, for the import, and a fan-out raises it
while the job that writes the batches still holds its own 1 — the import, or an image batch
handing its products on — so it cannot reach zero before every batch exists. Each job
of the pipeline takes one off in the transaction of its first terminal transition — `SUCCEEDED`,
`DEAD_LETTERED` or `CANCELLED`, whoever writes it: the worker, a cancel, the sweep — and adds one
to `failedChildren` unless it succeeded. That transaction clears the job's `pendingInPipeline`,
so a job takes one off once: a re-drive afterwards does not count again. The transaction that
takes the counter to zero also writes the `pipeline.finalize` job and its outbox row, keyed
`pipeline:<id>:finalize`. There is no moment at which the last job has finished and nothing
records that the parent is due: a crash after that commit leaves an outbox row the relay
publishes (A24).

**`pipeline.finalize`** is a job type no client submits: it is in `JobType`, so it needs a
handler to build, and not in the submit union, so `POST /jobs` refuses it. It reads the
pipeline's jobs, then writes the pipeline's `status`, `summary` and `finishedAt` in one update
conditional on the status still being `RUNNING`, so a second delivery changes nothing. The read
and the write are `JobTransitionService`'s, beside the counter's, so one service writes the
`Pipeline` row; the handler only sums it up, and is given no `PrismaService`. Its owner
cannot cancel it (`409 JOB_NOT_CANCELLABLE`): nothing would write a second, and the pipeline would
stay `RUNNING`. _Built in E.3, with the counter._

| Status | When |
|---|---|
| `COMPLETED` | The import wrote its batches, and every job of the pipeline succeeded the first time it finished |
| `COMPLETED_WITH_ERRORS` | The import wrote its batches, and some job — the import included — did not succeed the first time it finished (A22) |
| `FAILED` | The import never wrote its batches: it failed or was cancelled first, so nothing else in the pipeline had a file to come from |

The status turns on `fannedOutAt`, not on the import's status. An import killed on its last
attempt after its fan-out committed is dead-lettered, but every batch exists and runs; and an
import dead-lettered before it, then re-driven to success, holds no place any more and writes no
batch.

A product that failed inside a batch that succeeded is not an error of the pipeline: it is data
in the summary, as an import's invalid rows are data in its result (D22).

```jsonc
// summary — products counted from the batches that succeeded, over every attempt of each
{ "import": { "rows": 120, "imported": 118, "invalid": 2 },
  "enrich": { "batches": 6, "failedBatches": 1, "enriched": 95, "failed": 3 },
  "images": { "batches": 3, "failedBatches": 0, "processed": 110, "failed": 2 } }
```

`failedBatches` counts the batches that had not succeeded when the pipeline finished; the status
counts first outcomes. So a batch that failed and was re-driven to success before the last job
finished leaves `COMPLETED_WITH_ERRORS` with `failedBatches: 0`: the run had an error, and nothing
is left failed.

**A failed batch** leaves its products as they were and is re-drivable like any dead letter (A22).
A re-drive does not reopen its pipeline: the status says how the run went, and the products show
what the re-drive did. A cancelled job of the pipeline counts as one that did not succeed; there
is no cancel for a whole pipeline. _Built in E.4: A22 takes the model down for one batch
(`[llm:down]`, §6.3d), which is dead-lettered once its five attempts are spent._

`GET /pipelines/:id` answers with the status, the import's job id, how many of the pipeline's
jobs of each type are in each status — which is how a client follows a run, and finds a failed
batch — and the summary once finished. `POST /pipelines` answers with the same, and `replayed`:

```jsonc
// running
{ "id": "…", "userId": "…", "idempotencyKey": "nightly-2026-11-25", "correlationId": "…",
  "status": "RUNNING", "importJobId": "…",
  "jobs": { "import.csv": { "SUCCEEDED": 1 },
            "ai.enrich": { "SUCCEEDED": 3, "RUNNING": 1, "QUEUED": 46 },
            "image.process": { "SUCCEEDED": 20 } },
  "summary": null, "createdAt": "…", "finishedAt": null }

// finished — the summary adds up what each stage's succeeded batches did
{ …, "status": "COMPLETED_WITH_ERRORS", "finishedAt": "…",
  "summary": {
    "import": { "rows": 1001, "imported": 1000, "invalid": 1 },
    "enrich": { "batches": 50, "failedBatches": 1, "enriched": 975, "failed": 5 },
    "images": { "batches": 20, "failedBatches": 0, "processed": 990, "failed": 10 } } }
```

`import` is `null` when the import did not succeed. Its counter and the fan-out time are kept
from the answer: they are the server's bookkeeping, not the run's.

AI batches run at the AI queue's 20 a minute (§8.4): a full store's 5 000 products are 250
enrichment batches, some 12 minutes, and the pipeline finishes when the last of them does.

### 6.3f API keys — a seller's own system, without a login (PF)

A login gives a token that expires in minutes, which suits a person. A seller's script — a
nightly import, a sync with their shop — has no person to log in, so it uses an API key: a
long-lived secret its owner makes once and puts in the script's configuration.

**The key** is `relay_` and 43 characters of base64url: 32 random bytes. The prefix makes a
leaked key recognisable, to its owner and to secret scanners. Only its SHA-256 is stored, and
the secret is returned once, by the request that made it (A26). Not Argon2, as for a password:
a slow hash protects a secret a person chose and an attacker can guess; 256 random bits cannot
be guessed, and a key is checked on every request, where a slow hash would cost each one.

**Using it.** `Authorization: Bearer relay_…`, the header a login token uses — and which request
logs already redact; the line that closes a request names the key by its id (§12.1).
`ApiKeyGuard`, beside `JwtAuthGuard`, lets it in: `401` for a key no unrevoked key hashes to,
`403 API_KEY_DISABLED` for one the account's plan switched off (below),
`403 API_KEY_NOT_ALLOWED` on a route for a person, `403 API_KEY_SCOPE_MISSING` for a method its
scopes do not cover. A key acts as its owner: the same ownership checks, the same rate limits and
caps, counted per account (D32). `read` lets it make the `GET` requests of jobs, pipelines and
products, `write` the `POST`s of jobs, pipelines and uploads. It reaches nothing else: not `/auth`, not
`/api-keys`, not the socket. Only a session makes, lists and revokes keys, so a leaked key
cannot make itself a successor or revoke its owner's others.

**Revocation is immediate** (A25). Every request looks its key up by hash, unrevoked; nothing
caches the answer, so a key revoked a moment ago is refused on the next request, by every API
instance, with no restart. The lookup is one indexed read.

**`lastUsedAt`** is written at most once a minute per key, and after the request has been let
through rather than as part of it: a key in a tight loop must not turn every request into a
write, and a failed write is logged, never a failed request.

An account holds as many switched-on keys as its plan allows (`429 TOO_MANY_API_KEYS`):
**one on Free**, five on Pro ([BILLING_SPEC](BILLING_SPEC.md) B2). On Free a seller connects one
system, and there is one key to account for. Rotating it means revoking the old key before making
the new one, so the seller's script is without a key for the moment in between. A downgrade
revokes nothing: it switches off all but the oldest keys up to the new limit (`disabledAt`), and
an upgrade switches them back on (B5). A switched-off key counts against no limit, and can still
be revoked.

**The operator's control**, for the `ADMIN` role only. `GET /admin/api-keys` lists every
account's keys with their owner and `lastUsedAt`, so a revoke is not made blind.
`POST /admin/api-keys/revoke` revokes every unrevoked key, or one seller's by their email: the
answer to a leak that is not one seller's, or to a seller who should no longer have one. `dryRun`
counts what it would revoke. Each revoke is logged with the admin's id and whether it was one
account or all. `API_KEYS_ENABLED=false` turns the feature off: no key is made
(`403 API_KEYS_DISABLED`) and none authenticates, while owners can still list and revoke theirs.
It is read at boot, so it takes a restart; revoking every key is the immediate stop. An account is
made an admin in the database — `UPDATE "User" SET role = 'ADMIN' WHERE email = …` — and the role
reaches its token at its next login or refresh: within the access token's 15 minutes for a client
that keeps its session alive. _Built in F.1 (the keys and their revoking) and F.2 (using
them: A25, A26)._

### 6.3g `GET /products/export` — the catalog as a CSV file

A seller takes Relay's work back to their store as one file, and can edit it and send it back
through the import. The list pages 100 at a time and counts against the 300-a-minute baseline,
so 5 000 products would be 50 requests; the export is one.

**What it holds.** Every product the filters match — the list's own, and-ed the same way (§6.2)
— by sku, as the list orders them. One row per product, under a header, in this order:

| Column | Value |
|---|---|
| `sku`, `name`, `price`, `currency`, `description`, `imageUrl` | The import's own columns under its names (§6.3b), so the file imports back as it is. `price` in the form the import reads, `59.00`, written from the cents so it reads back exactly; `description` and `imageUrl` empty when the product has none. `imageUrl` is the seller's own link |
| `enrichmentStatus` | `PENDING`, `READY` or `FAILED`, as the list reports it (§6.3d): `PENDING` for an answer about text or a photo the product has since replaced, or made under older instructions |
| `category`, `tags`, `brand`, `color`, `material`, `size`, `gender`, `ageGroup`, `seoTitle`, `seoDescription`, `generatedDescription` | The enrichment's answer, only where `enrichmentStatus` is `READY`, and otherwise empty: a stale answer is about a product that is no longer there. `tags` in one cell, joined by `, `, what most store imports read; an attribute the model left `null` is empty |
| `imageStatus` | `PENDING`, `READY` or `FAILED` (§6.3c); empty for a product without an `imageUrl` |

The import skips every column after the first six. The processed image sizes are not in the
file: their links are signed for an hour (§6.3c), and the file outlives that. Stable links would
be their own change.

**The file's form.** UTF-8 with a byte order mark, which Excel needs to read a name outside
ASCII, as the import's error report has. A cell holding a comma, a quote or a line break is
quoted. A cell starting with `=`, `+`, `-`, `@`, a tab or a carriage return, or their full-width
forms, is written with a `'` before it (csv-stringify's `escape_formulas`): a spreadsheet would
otherwise run `=HYPERLINK(…)` from a seller's own file as a formula. The import takes that `'`
off again (§6.3b), so an exported file imported unchanged changes no product, `updatedAt`
included — an import leaves a row that holds the file's values as it is.

**How it is answered.** Streamed as it is read, 500 products at a time by sku: memory holds one
batch, a few megabytes with every description at its longest, whatever the catalog's size. The
first batch is read before anything is sent, so a failure to read it is still a JSON error; one
part way through cuts the connection off, which a client sees as a failed download, never as a
complete file. No link is signed. Each batch is its own query, not one snapshot: a product
imported while the file is being sent appears if its sku is still ahead, as it would to a client
paging through the list. Timed with 5 000 products whose descriptions are all 5 000 characters,
a 25 MB file: 0.3 s for the whole file, 0.4 s with `?enrichment=READY`, whose hash every row
needs; at most 8 MB held while a slow reader took it, where the whole catalog read at once holds
27 MB.

**Errors** stay JSON envelopes, as everywhere (§6.1): `400 VALIDATION_FAILED` for what the list
refuses, and for `?limit=` and `?cursor=`; `401`; `429 TOO_MANY_REQUESTS` past 10 a minute per
account, since each is a whole catalog where a page is a hundred. `Content-Disposition` is in
CORS's exposed headers, so a dashboard can save the file under the server's name. A `read` key
may export (§6.3f).

### 6.4 Validation

Nest 12's first-party `StandardSchemaValidationPipe` with Zod schemas, registered globally.
`nestjs-zod` is **not** used (§13.2).

- Body, params, and query validated at the edge; services assume clean input.
- `.strict()` on every object schema **at the edge** — mass-assignment protection. A client
  cannot smuggle `status`, `attempts`, or `userId` into a submit body, and a mistyped payload
  field is a `400` instead of a silently applied default.
- `payload` is validated by a **discriminated union on `type`**, so a `CHARGE` payload missing
  `amountCents` is a `400` at the edge, not a terminal failure discovered in a worker four
  seconds later.
- Path `:id` is validated as a UUID — a malformed id is a clean `400`, not a `500` from a
  Postgres cast error.
- **Text bound for Postgres refuses U+0000** (`storableText`), the one character `text` and
  `jsonb` cannot store. Let through, it fails the whole write it is part of: a submit answers
  `500`, an import batch fails on every attempt until the job dead-letters. Refused at the edge it
  is a `400`, or one bad row with its reason. The worker's re-parse can carry the same check,
  since no stored value holds the character.
- **The worker re-parses the stored payload** before running it, against the same per-type
  schema but **without `.strict()`**. The row it reads may have been written by a newer deploy,
  so an unknown field is dropped and ignored. Rejecting it would dead-letter every job in
  flight during a rollout — and because that failure is terminal, BullMQ would never hand those
  jobs to the new worker that does understand the field. Unknown-key strictness is part of the
  client contract, not of execution.

Three checks, three homes: shape → pipe (`400`); business rules → service
(`404`/`403`/`409`); integrity → database. The worker's re-parse is a fourth, answering a
different threat: not a bad client, but a schema that moved underneath a row already queued.

---

### 6.5 The API reference — `/docs` (PF)

`GET /docs` serves the reference a developer integrating with Relay reads — Swagger UI — and
`GET /docs/openapi.json` the OpenAPI 3.0 document it is drawn from. Both are public, and outside
the guards: the reference says how to sign in, so it cannot ask for it.

**Drawn from the code, and checked against it.** Requests are documented from the Zod schemas
the routes validate with — `@nestjs/swagger` reads the schema each `@Body`, `@Query` and `@Param`
is given, through Zod's Standard JSON Schema — so a field the API accepts and one the reference
lists cannot differ. Answers have Zod schemas of their own (`*.responses.ts`), strict, which the
reference shows inside the success envelope; a test calls every public route and parses each
answer with them, so a field a route adds without documenting it, or a documented one it stops
giving, fails it. Every operation's `default` answer is the error envelope, documented once.

**Signing in, as the guards decide it.** Two bearer schemes, `session` and `apiKey`.
`@AllowApiKeys()` marks a controller's routes with both, in the same decorator that lets
`ApiKeyGuard` accept a key there, so the reference cannot say a key works where it is refused.
The page's introduction explains sessions, keys and their scopes, the `Idempotency-Key` header,
the envelope, rate limits and cursors.

Left out: the operator's `/admin` routes, `/health` and `/ready`, which are the platform's, and
the scaffold `GET /`. _Built in F.3._

## 7. Reliability rules

Numbers in this section are contractual — the assertions in §14 verify them.

### 7.1 Two idempotency guards, not one

They protect different operations at different layers, and a spec that names only the first
still double-charges.

| | Submit guard | Effect guard |
|---|---|---|
| **Protects against** | The *client* retrying `POST /jobs` | The *queue* redelivering a job after a crash |
| **Question it answers** | "Did we already accept this request?" | "Did we already do this thing?" |
| **Enforced by** | `UNIQUE (userId, idempotencyKey)` on `Job` | `UNIQUE (effectKey)` on `SideEffect` |
| **Key** | D1 | Deterministic from `jobId` (§7.4) |
| **Fails how** | Duplicate job rows | **Duplicate charges** |

Assertion A3 (kill the worker mid-job) is the test that fails if only the submit guard exists.

> **DECISION — D1 · Who mints the idempotency key, and what is its scope?**
>
> **Status: RESOLVED.** Blocks phase 4 — the *scope* half is the unique index in the phase-4
> migration.
>
> - **(a) Client-supplied `Idempotency-Key` header, treated as opaque.** Correct for client
>   retries — *if the client reuses the key*. A naive client that generates a fresh UUID per
>   retry gets duplicate jobs, and the server cannot detect it.
> - **(b) Server-derived:** `sha256(userId | type | canonicalJson(payload))`. Dedups even a naive
>   client. But "submit the same job twice on purpose" becomes impossible — a real product
>   constraint, not just a technical one.
> - **(c) Both:** client key wins when present, server-derived hash as the fallback.
>
> Sub-questions the answer must also settle:
> - **Scope.** This spec assumes **per-user** (`UNIQUE (userId, idempotencyKey)`). A global unique
>   index would let user B's key collide with user A's — both an information leak and a
>   correctness bug. Confirm or change.
> - **Lifetime.** Forever, or does a key expire after some TTL and become reusable? Forever is
>   simpler and makes the unique index sufficient; a TTL requires a sweeper and a compound key.
> - **If (b) or (c): canonicalisation.** A key hashed from a payload containing `Date.now()`, a
>   UUID, a float, or unordered object keys is not a key — it is a random string with extra
>   steps. Define stable key ordering and the excluded fields.
>
> **DECIDED 2026-09-01 — (a), scoped per user, no expiry.** The client sends an opaque
> `Idempotency-Key` header; the guarantee is `UNIQUE (userId, idempotencyKey)` on `Job`.
>
> **Why:** it matches the prevailing industry contract, so integrating clients need no bespoke
> handling. Per-user scope is the load-bearing half — it ships in the phase-4 migration and
> prevents one user's key from colliding with another's. No expiry keeps the unique index
> sufficient on its own, with no sweeper to maintain. "Who mints the key" is cheap to change
> later; the index is not.

**Design rule.** Both guards are mandatory. The submit guard alone satisfies A1 and still fails
A3: a redelivery issues no HTTP request and inserts no `Job` row, so the submit index is never
consulted. Any review of this area checks for two distinct unique constraints, on two tables,
written by two different processes.

### 7.2 What `Idempotency-Key` is required on

Required on `POST /jobs` and `POST /pipelines`. A submit without the header is a `400` — not a
silently-accepted unguarded job. Making it optional means the guarantee is opt-in, and the one
client that forgets is the one that double-charges. A key beginning with `pipeline:` is a
`400 IDEMPOTENCY_KEY_RESERVED`: that prefix is the server's, for a pipeline's own jobs (§6.3e).

### 7.3 The insert is the check

Never `SELECT` for an existing key and then `INSERT`. Two concurrent submits both see "not
found", both insert, and the guarantee is gone — the classic check-then-act race.

```
attempt INSERT
  → success            → new job, enqueue it
  → P2002 unique error → replay: load the existing row, return it with replayed: true
```

The unique index is the coordinator. Catching `P2002` is the control flow, not an error path.

### 7.4 `effectKey` derivation

Deterministic and stable across redeliveries of the same job:

```
effectKey = `${jobId}:${kind}`          // e.g. "3f2a…:charge"
```

`jobId` is stable (the row already exists before the job is ever enqueued), so every redelivery
of that job derives the same key. **Not** the attempt number — that changes per delivery and
would make each retry look like a new effect. **Not** a timestamp. **Not** the BullMQ job id
either: since §7.5a that is `${jobId}.${outboxId}`, new for every re-drive, so a key built on it
would let a re-driven job repeat an effect that already landed.

A job with multiple side effects gets one ledger row per effect (`:charge`, `:notify`), each
inserted in the same transaction as its own effect. A multi-step job that is not
per-step-guarded will redo earlier steps on retry.

### 7.5 Retry policy

| Setting | v1 value |
|---|---|
| `maxAttempts` | 5 (per-job, client-overridable up to 20) |
| Backoff | Exponential, base 1000 ms: `2^(attempt-1) * 1000` → 1s, 2s, 4s, 8s, 16s |
| Jitter | **Required.** Full jitter: `random(0, computed)`. Without it, a batch that fails together retries together, and the spike recurs at every doubling |
| Terminal errors | Skip retries entirely — straight to `DEAD_LETTERED` (§7.7) |

BullMQ implements the backoff: `backoff: { type: 'exponential', delay: 1000, jitter: 1 }`, where
`jitter: 1` is full jitter — a delay drawn between 0 and the computed one. `jobOptions()` in
`job-queue.ts` builds it for the direct path and the relay alike. Which counter is *policy* is D7.

### 7.5a One queue entry per outbox row

The BullMQ job id is `${jobId}.${outboxId}`, not `jobId`. This is forced by two facts that
only show up together:

- `add()` is **silently ignored** when a job with that id already exists in any set, including
  the `completed`/`failed` sets that `removeOnComplete`/`removeOnFail` retain. It returns the
  existing job, so the caller cannot tell the difference from the return value.
- `remove()` **refuses a locked job** and returns `0` rather than throwing.

With a job-scoped id, a re-drive issued while an earlier delivery still holds the lock therefore
removed nothing, enqueued nothing, and reported success — and `markPublished()` then stamped the
outbox row, disarming the one guard that would have recovered it. A re-drive is a **new message**,
so it gets a new row and a new entry, and `add()` can only ever collide with a redelivery of the
same message, where deduplication is the correct behaviour. Duplicate *delivery* is still handled
where it always was: `claim()` and `effectKey`, not the queue id.

(`.` as the separator because BullMQ rejects `:` in a custom job id unless it splits into exactly
three parts — the same restriction that renamed the queue in §8.1.)

### 7.6 Stalled jobs — what BullMQ actually does

Worth stating precisely, because the mental model most people have is wrong:

- **There is no `stalled` state.** There is a *stalled event*, fired when an active job's lock is
  not renewed within the check window (~30 s default).
- A stalled job is moved **back to wait** and redelivered. Once `maxStalledCount` (default **1**)
  is exceeded it is *still* moved back to wait, but with a deferred failure recorded
  (*"job stalled more than allowable limit"*); the next worker to pick it up short-circuits to
  its failure path instead of running it. The queue never fails it in place.
- **A job can stall itself.** Blocking the event loop prevents lock renewal, so a CPU-bound
  processor is redelivered even though nothing crashed. This is why `MOCK` must `await sleep()`
  and never spin — otherwise reliability measurements reflect the fixture, not the system.
  Filling libuv's threadpool does not (D10): a renewal is a command on an open socket, and only
  DNS lookups, file access and `sharp`'s own work wait for a pool thread.
- A stall-induced redelivery is **not** an error retry. It interacts with whichever attempt
  counter D7 makes authoritative, and the two counters will diverge the first time it happens.
- **When `maxStalledCount` is exceeded, `process()` is never called.** The worker reads the
  deferred failure the stalled-checker wrote and goes straight to `handleFailed`, so no code in
  this repo observes the job — it would stay `RUNNING` for ever, below its own retry budget, and
  `POST /jobs/:id/retry` would refuse it because the row is not `DEAD_LETTERED`. The worker must
  therefore finalise from the `failed` **event**, gated on `job.finishedOn`: `failed` fires on
  every failed attempt, but `finishedOn` is set only once the queue has stopped redelivering.
- **That event is heard once — the one at-most-once step in the system.** It fires in memory, in
  one worker; if that worker dies before `abandon()` lands, or Postgres refuses the write, nothing
  ever fires it again, and the row stays `RUNNING` past both a re-drive and a cancel. So every
  worker also runs a **sweep** (`RELAY_SWEEP_INTERVAL_MS`, default 60 s): a `RUNNING` row whose
  latest queue entry is missing, or finished more than 30 s ago, is dead-lettered
  `DELIVERY_ABANDONED`. It asks the queue, not a clock — a long job is legitimately `RUNNING` for
  hours — and leaves waiting, delayed and active entries alone. The 30 s keeps the event the normal
  path and the sweep its backstop rather than a racer. The write is pinned to the status, the
  `lease` and the delivery (no newer outbox row) the sweep read, so a job claimed or re-driven in
  between is never finished on stale evidence. It also finishes a processor that returned without
  finishing its row, whose entry ends `completed`.
- **A job no attempt ever claimed is the sweep's too.** With Postgres unreachable, the check
  before the claim throws on every delivery, and the queue fails the entry with the row still
  `QUEUED` at `attempts = 0`. `abandon()` refuses that row: it stands `attempts > 0` in for the
  ownership token it does not have. So the sweep reads `QUEUED` rows as well, once their latest
  outbox row is published — before that they wait for the relay, not the queue. They are
  dead-lettered rather than re-enqueued: an enqueue would hide what went wrong (a Redis that lost
  its data would be refilled silently) and could loop on a cause that persists, while a dead letter
  is visible and one re-drive by `errorCode` brings them all back. The sweep costs one Redis read
  per unfinished job per tick, and pages by `id > last` rather than an offset, since the last row
  of a page is often the one it has just finished.
- **A row the sweep cannot finish is logged and passed over.** A finish Postgres refuses — a
  `CHECK` the row's own data breaks — is refused on every sweep, so thrown it would stop each one
  at that row, and no row after it would ever be checked. It is logged with the reason and left
  for someone to repair. A queue that cannot be asked still stops the sweep: that is true of every
  row.

### 7.6a Shutdown — a deploy hands running work back

`SIGTERM` is a deploy, not a failure, and must cost a running job neither its work nor an attempt.

- **The worker drains before anything it uses is closed.** Nest runs every module's
  `onModuleDestroy` before any `onApplicationShutdown`, and `@nestjs/bullmq` closes its workers
  in the second; the S3 client and Redis close in the first. So `JobsProcessor` closes the BullMQ
  worker in its own `onModuleDestroy`, which runs first because its module is the root — Nest
  destroys modules in the reverse of their init order. Draining any later, a job mid-upload loses
  its S3 client and a retry is spent on a deploy.
- **A running handler is told to stop at its next safe point.** From the signal on,
  `shouldStop()` is true (D22), so an import stops after its committed batch and an image batch
  after the product in hand. A drain that waited for whole jobs could outlast the orchestrator's
  grace period — Docker's is 10 s — and end in `SIGKILL` and a stall.
- **The stopped job goes back to the queue unspent.** The row moves `RUNNING → QUEUED` with
  the attempt given back (`release`, §5.2), and the queue entry moves to delayed rather than
  failing, which would spend one of the queue's attempts and wait out a backoff. The next worker
  claims it and resumes from what was committed. A cancel requested meanwhile wins: the job ends
  `CANCELLED`, not queued.
- **A handler with no safe point runs to the end of its drain.** `CHARGE` has one effect and
  calls no `shouldStop()`; if it outlasts the grace period it is killed and redelivered like any
  crash, and the ledger dedupes the effect (§7.1).

Measured by A5e: the drain takes under a second mid-batch, the product in hand reaches S3 after
the signal, and the job finishes on the next worker at `attempts = 1`.

### 7.7 Error taxonomy

The worker classifies every failure into exactly one of three:

| Class | Example | Worker behaviour |
|---|---|---|
| **Transient** | DB connection blip, mock random failure, an image host that is down | Throw a plain `Error`, or a `RetryableJobError` when its message is written for the job's owner → BullMQ retries with backoff |
| **Terminal** | Payload fails a business rule, user deleted, unknown job type | Throw `TerminalJobError`; the processor dead-letters the job and throws **`UnrecoverableError`** → no further retries |
| **Poison** | Repeated transient failures that exhaust `maxAttempts` | Falls through to `DEAD_LETTERED` on the last attempt |

Without this taxonomy, a validation bug burns all five attempts over 31 seconds and lands in the
dead letter with a useless error message. (`UnrecoverableError` replaces the removed
`Job#discard()` from BullMQ v5.)

**What a job's owner reads.** `error.message` reaches the owner through `GET /jobs/:id` and the
socket, so it follows the HTTP filter's rule: only an `AppError`'s message — words written for the
owner, as `TerminalJobError`'s and `RetryableJobError`'s are — is stored as it is. Anything else
(Prisma naming a table, S3 naming the principal it refused, a socket naming an internal address) is
stored as `Internal error; the worker's log has it under correlationId <id>`, and the worker logs
the text. The correlation id is the id of the request that queued the attempt — the submit's, or a
re-drive's — which the owner already holds (§15.2, 8.7). A `failed`
event's message is stored only when it is an `UnrecoverableError`: BullMQ's own (a stall past the
limit) or the processor's, already made safe.

> **DECISION — D5 · The ordering of "persist" and "enqueue"**
>
> **Status: RESOLVED.** Sequenced by §17: (b) in phase 5, (c) in phase 6, with assertion A6
> quantifying the exposure in between.
>
> This is the decision most first-draft specs make by accident, by writing "we persist the job and
> enqueue it" as one bullet — specifying an atomic operation that does not exist.
>
> - **(a) Enqueue inside the Prisma transaction.** **Wrong, and worth understanding why:** Redis
>   does not participate in the Postgres transaction, so a rollback leaves a queue message
>   pointing at a row that never existed. It also parks an interactive transaction open across a
>   network call.
> - **(b) Commit, then enqueue.** Correct on the happy path. A crash in the gap leaves a committed
>   `QUEUED` row that nobody will ever run — silent, permanent loss.
> - **(c) Transactional outbox.** Commit the `Job` row and an `Outbox` row atomically (§4.5); a
>   relay publishes pending outbox rows and marks them sent. Closes the hole. Adds a relay and
>   at-least-once publishing — which is fine, because §7.1's effect guard already made the
>   consumer idempotent.
>
> **Recommendation:** **(b) for phases 4–5, with the hole named and A6 written to prove it; (c) in
> phase 6.** Shipping (c) first hides the failure mode you are building this project to
> understand.
>
> If (c): **who relays?** A `@nestjs/schedule` tick in the API, a dedicated relay process, or
> Postgres `LISTEN/NOTIFY`. Each has a different failure mode when the relay itself dies — say
> which one you are accepting.
>
> **DECIDED 2026-09-01 — (b) for phases 4–5, (c) in phase 6.** Phase 5 commits the `Job` row and
> then enqueues. Phase 6 replaces that with the outbox, relayed by a `@nestjs/schedule` tick
> inside the API process.
>
> **Why (b) first:** the gap is small and the rows are durable, so (b) is acceptable through
> phase 5 provided it is measured rather than assumed. Assertion **A6** quantifies the exposure
> before (c) closes it.
>
> **Why a `@nestjs/schedule` tick as the relay host:** fewest new moving parts — no third
> deployable. Its failure mode is honest and worth naming: **if the API process is down, nothing
> relays, so jobs sit unpublished until it returns.** Acceptable because the rows are durable and
> the relay catches up; revisit if the API ever becomes the flaky tier.

### 7.8 The forbidden operations

Three rules that are checkable in review:

1. **Never enqueue inside a Prisma transaction.** Redis does not roll back. A rolled-back
   transaction leaves a queue message pointing at a row that does not exist, and the network call
   holds an interactive transaction open against its timeout.
2. **Never perform a side effect inside a transaction** — only *record* it. The transaction
   commits the ledger row and the status together; the effect itself (once it is real) happens
   outside, guarded by the ledger.
3. **Never emit a WebSocket event before commit.** Emit a state the DB then rolls back and
   every listening client is permanently wrong (§9.3). The same ordering rule applies to cache
   invalidation: commit first, then publish.

**The one exception: Stripe, under the account's lock** (BILLING_SPEC B4.1, B4.4). Two
transactions call Stripe on purpose. The billing sync lists the customer's subscriptions inside
the transaction holding the account's lock, because that lock is what orders two syncs' reads:
fetched before it, an older read could be written after a newer one. Checkout creates the Stripe
customer inside it, with the idempotency key `relay-customer:<userId>`, so a rolled-back
transaction's customer is the one Stripe returns on the retry. Each makes one request, bounded:
the SDK gives up after 5 s and never retries, and the transaction's timeout is 10 s. Any other
call out of a transaction is still a violation of rule 2.

### 7.9 Requests to a URL a user supplied

A product's `imageUrl` is the seller's, and the worker fetches it from inside our network. Left
unguarded that is server-side request forgery: `http://169.254.169.254/latest/meta-data/` hands
the attacker the cloud credentials of whatever host the worker runs on. Every such request goes
through `GuardedDownloader` (`src/outbound/`), which allows only what the seller could reach
themselves:

- **`http` or `https`, port 80 or 443, no credentials in the URL.** A port is a choice of
  service; allowing any would let a URL probe whatever else a public host runs.
- **Public unicast addresses only — an allow-list.** Every other range has a name in `ipaddr.js`
  (loopback, private, link-local, carrier-grade NAT, multicast, and the IPv6 forms that carry an
  IPv4 address inside: mapped, NAT64, 6to4, Teredo), so none has to be remembered to be refused.
  One has no name there — `::/96`, the deprecated IPv4-compatible form, which reads as unicast —
  so an IPv6 address must also be in `2000::/3`, the block public addresses are given from.
- **The address is checked inside the connection's own DNS lookup**, on the addresses it will
  connect to — every one of them, since a name answering one public and one private address
  leaves the choice to the connection. Checking the name first and connecting after would resolve
  it twice, and a name can answer public to the check and private to the connect (DNS rebinding).
  For the same reason no socket is pooled: a reused one would skip the lookup.
- **An address written as the host is checked separately.** Node does not run the lookup for an
  IP literal, so without this check `http://10.0.0.1/` would connect. The URL parser has already
  normalised `2130706433` and `0x7f.1` to `127.0.0.1`.
- **Redirects are followed by hand, at most 3, and each is checked like the first URL** — a
  redirect to the metadata service is the classic way past a guard that looks only at the URL it
  was given. A `Location` that is not a URL fails for good: it is the server's answer.
- **One timeout for the whole download, a byte cap counted as the bytes arrive** — a declared
  length can be absent or a lie — and a content-type the caller names.

Every failure says whether asking again could change it: a refused address, a 404, a 4xx other
than 408 and 429, a host that does not exist or a certificate that does not verify are permanent;
a timeout, a 5xx, a 408, a 429 or a host none of whose addresses answered are not (§7.7). A
network failure is named by its code — `ECONNREFUSED`, not Node's message, which carries the
address. A message names what was refused, never what a host name resolved to: it reaches the URL's owner as the product's `image.error` (§6.3c), and a
resolved internal address would map the network for whoever asks. For the same reason a name that
does not exist is answered exactly as one that resolves privately: told apart, the two would let a
seller list which internal names exist, one URL at a time.

---

## 8. Queue topology

### 8.1 Queues

Two queues, with the BullMQ **job name** set to the `Job.type`: `relay-ai` for `ai.enrich`, and
`relay-jobs` for every other type. `queueFor(type)` decides, when the job's outbox row is written,
and the row records it, so a delivery goes where its row says whatever a later deploy routes the
type to. A row naming a queue the running deploy does not know stays unpublished, holding nothing
else back.

A third, `relay-billing`, carries no `Job`: each entry is a stored Stripe event whose account the
worker syncs ([BILLING_SPEC](BILLING_SPEC.md) B4.3, B4.4). The webhook queues it directly, not
through the outbox: it answers Stripe only once the entry is queued, so a failure before that is
a non-2xx Stripe delivers again, and Stripe's retries do the outbox's work.

> **Corrected 2026-10-16:** originally specified as `relay:jobs`. BullMQ v6 rejects a queue name
> containing `:`, which it reserves as its Redis key separator (`Error: Queue name cannot
> contain :`). Namespacing belongs in the `prefix` option, not the name.

> **DECISION — D6a · One queue or one per type?**
>
> **Status: RESOLVED for `ai.enrich` (PD, 2026-11-19); open for the rest — phase 10.** A provider's
> rate limit forced the split before any starvation was measured: a BullMQ limiter is per queue.
> Every other type stays on `relay-jobs` until the load test shows one starving another.
>
> - **(a) One queue, job name = type.** Simplest. One slow type starves the others — worker
>   concurrency is shared across all types.
> - **(b) Queue per type.** Isolation, per-type concurrency and rate limits. More wiring; the
>   worker must register every queue, and adding a type touches the worker's module.
> - **(c) One queue plus priorities.** Ordering control without isolation — priority does not
>   prevent starvation of the low-priority class, it guarantees it under sustained load.
>
> **Recommendation:** (a) for v1. With two mock job types there is nothing to isolate, and the
> trigger for splitting is measurable (§16). Do not pre-build isolation you cannot observe.
>
> **Resolution:** (b) for `ai.enrich` alone, `relay-ai` with a limiter of its own (A29); (a) for
> the rest until phase 10's measurement.
>
> **Phase 10, measured 2026-12-01 — not split.** The starvation run met the trigger: 100 `MOCK`
> jobs of 10 s held all ten slots for some 100 s, and `CHARGE` waited p95 92.9 s against 5 s
> (§15.3). The rule fixed before the run said split; the queue is not, by the owner's call: the
> pair measured are the test types, which nothing real depends on, and the API is not to change in
> phase 10. The risk stays for the types that are real: a large `image.process` batch or
> `import.csv` holds `relay-jobs`' slots while another account's small import, or a pipeline's
> `pipeline.finalize`, waits behind it. Reopened when that is measured on real work.

### 8.2 Job options

```ts
// jobOptions(jobId, outboxId, maxAttempts) in job-queue.ts — the direct path and the relay both use it
{
  jobId: messageId(jobId, outboxId),  // `${jobId}.${outboxId}`: one entry per outbox row (§7.5a)
  attempts: maxAttempts,
  backoff: { type: 'exponential', delay: 1000, jitter: 1 },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 86_400 },
}
```

**`jobId` is not durable dedup.** BullMQ ignores a duplicate job id only *while the job is in the
queue*; jobs removed by `removeOnComplete`/`removeOnFail` are no longer considered duplicates. So
with any sane retention config, jobId-based dedup silently expires. It is a cheap first filter.
**The Postgres unique index is the guarantee.** The same applies to BullMQ's `deduplication`
option — a lifecycle/time-window feature, not a correctness guarantee.

### 8.3 The queue message

```jsonc
{ "jobId": "…uuid…", "correlationId": "01J…" }
```

**Only the id, never the payload.** The payload of record lives in the `Job` row; the worker loads
it. This costs one read per job and eliminates an entire class of bug — payload drift between two
stores, and PII sitting in Redis where this spec says data is disposable. The `correlationId`
rides along so the worker's logs join the submitting request's logs (§12.1).

### 8.4 Worker

| Setting | v1 value |
|---|---|
| Concurrency | `relay-jobs`: `5` per worker process (`WORKER_CONCURRENCY`); `relay-ai`: `2` (`AI_WORKER_CONCURRENCY`) |
| Rate limit | `relay-ai` only: `AI_QUEUE_LIMIT_MAX` jobs start per `AI_QUEUE_LIMIT_DURATION_MS`, 20 a minute by default. Kept in Redis for the whole queue, so more workers do not raise it |
| Instances | 1 in dev; ≥2 in the load test, to prove no double-processing |
| Registration | `JobDeliveryModule` registers every queue of `QUEUES`, in both roots; a `WorkerHost` class per queue is in the worker root only |

Processor shape is BullMQ v6 / `@nestjs/bullmq` v12:

```ts
abstract class QueueProcessor extends WorkerHost {
  async process(job: Job<JobMessage>): Promise<unknown> { /* … the same for every queue */ }
}

@Processor(JOBS_QUEUE, { concurrency })
export class JobsProcessor extends QueueProcessor {}

@Processor(AI_QUEUE, { concurrency, limiter: { max, duration } })
export class AiJobsProcessor extends QueueProcessor {}
```

A processor's options are read as its module loads, before `ConfigModule` has read `.env`, so the
worker's entry point loads `.env` first (`load-env.ts`); a variable already in the environment
wins. Each is parsed by the env schema, so it has the default and bounds the schema gives it.

Not the `@Process()`-decorated-method style — that is the legacy `@nestjs/bull` API and does
not apply here.

> **DECISION — D7 · What does the worker do on claim, and what happens when it dies?**
>
> **Status: RESOLVED in phase 6.** Trigger was: a killed worker leaves a row stuck in `RUNNING`.
> Phase 5 ships `WHERE status = 'QUEUED'`, which is sufficient there because phase 5 introduces
> neither crashes nor retries. The correct guard is chosen in phase 6 against observed
> behaviour, when stall semantics can actually be exercised.
>
> **On claim.** A blind `UPDATE status = 'RUNNING'` cannot tell a fresh job from a redelivery of
> one that already succeeded. A guarded transition can. But the naive guard
> `WHERE status = 'QUEUED'` rejects a legitimate redelivery after a stall, because that row is
> still `RUNNING`. Options:
> - **(a)** `WHERE status = 'QUEUED'` only. Count `0` → skip. Safe, but a stalled job is never
>   retried — it is stuck in `RUNNING` forever.
> - **(b)** `WHERE status IN ('QUEUED','RUNNING')`. Claims both fresh and redelivered jobs;
>   still refuses `SUCCEEDED` and `DEAD_LETTERED`, which is the case that matters.
> - **(c)** `WHERE status NOT IN ('SUCCEEDED','DEAD_LETTERED')`. Equivalent to (b) today,
>   survives adding a state later.
>
> **On death.** Nothing in Postgres changes — the row sits in `RUNNING` until something acts.
> What reconciles it: BullMQ's own stalled-detection redelivery, or a periodic sweeper? If the
> claim guard is (b)/(c), redelivery alone may reconcile the row and a sweeper is dead code. The
> case that decides it: when `maxStalledCount` is exceeded BullMQ fails the job permanently and
> no worker claims it again — nothing then moves the Postgres row out of `RUNNING`.
>
> **Which attempt counter is authoritative:** `Job.attempts` (Postgres) or BullMQ's
> `attemptsMade`? They *will* diverge — the first stall does it. Pick one for **policy** (when to
> dead-letter) and treat the other as observability. Two policies on two counters is a bug that
> only appears under failure, which is the worst time to find it.
>
> **DECIDED (phase 6) — claim (b), BullMQ redelivery, and `Job.attempts`.** `claim()` matches
> `status IN ('QUEUED','RUNNING')`: an allow-list refused `CANCELLED` the day it was added, where
> (c)'s deny-list would have let a worker claim and run a cancelled job. A dead worker's row is
> reconciled by BullMQ's stalled redelivery, whose `claim()` takes the `RUNNING` row over; a job
> past `maxStalledCount` is finalised from the `failed` event, and a sweep finishes the one that
> event loses (§7.6). `Job.attempts` is authoritative for policy; `attemptsMade` counts only
> failures, so it never reaches the budget first, and is observability. The ownership token is a
> second counter, `Job.lease`, which every claim increments and nothing resets. Until 2026-11-04 the
> token was `attempts` itself — and a re-drive's reset made it repeat, so a worker frozen in a
> job's previous life matched the first claim of its next one and its writes landed (A3c). Two
> counters, two jobs.

> **DECISION — D6b · What is the dead-letter path, physically?**
>
> **Status: RESOLVED in phase 6.** Trigger was: the first job that actually dies. The spec leaned
> (a), and the code confirmed it.
>
> - **(a) A terminal `Job.status = 'DEAD_LETTERED'` + `error`.** Queryable, durable, survives a
>   Redis flush. This spec assumes it.
> - **(b) BullMQ's `failed` set.** Trimmed by `removeOnFail`, lives in Redis — which §4.6 calls
>   disposable. Fine for debugging, wrong as storage.
> - **(c) A dedicated `dead-letter` queue** pushed to explicitly. Useful if a separate consumer
>   should react to failures; more machinery than v1 needs.
>
> And: **does a re-drive reuse the idempotency key?** It must — a re-driven job is the same job
> (same row, same `id`), so `effectKey` is unchanged and a re-drive of a job whose effect already
> landed is correctly a no-op. Confirm this is what §7.4 gives you.
>
> **DECIDED (phase 6) — (a).** `status = 'DEAD_LETTERED'` with `error = { code, reason?, message, attempt? }`
> (no `attempt` when the queue abandoned it, since no attempt owned it), `code` one of `DEAD_LETTER_CODES` (`TERMINAL_FAILURE`, `ATTEMPTS_EXHAUSTED`, `DELIVERY_ABANDONED`). A
> re-drive reuses the row, its `id` and so its `effectKey`: a re-driven job whose effect already
> landed dedupes rather than repeating it.

---

## 9. Realtime contract

### 9.1 Connection and auth

- Socket.io via `@nestjs/websockets` + `@nestjs/platform-socket.io`, namespace `/events`.
- **Authenticated on connect**, not per message — a socket cannot carry an `Authorization` header
  per frame. The access token is passed in the handshake `auth` payload; an invalid or expired
  token means the connection is refused, not degraded.
- Authentication is **socket.io middleware**, not `handleConnection`. Middleware rejects during the
  handshake, so the client gets a `connect_error` and never holds a connected socket; refusing in
  `handleConnection` accepts the connection and then drops it, which is "degraded", not "refused".
- On successful connect the socket joins the room `user:<userId>`. **The server assigns the room
  from the verified token — never from anything the client sends.** Identity from the token,
  ownership from the DB; the moment either comes from client input the check collapses.

### 9.2a Crossing the process boundary — D8

Transitions happen in the worker; sockets live in the API. The worker publishes a **domain fact**
to a Redis pub/sub channel and the API decides who should see it:

```
worker  --PUBLISH relay:job-updated-->  redis  --SUBSCRIBE-->  api  --to(user:<id>)-->  client
```

Not the socket.io Redis adapter: that exists so several *socket.io servers* can share rooms. The
worker is not one and should not become one to emit — it would couple the worker to the transport.

**Pub/sub is at-most-once and that is deliberate.** An event published while the API is restarting
or a client is between reconnects is gone; nothing retries it. This is sound only because of A7:
Postgres is the source of truth (D4) and the client's recovery is to re-read `GET /jobs/:id`.

Events therefore **do not go through the outbox**, and the reason is the cost of losing one:

| | lost enqueue | lost socket event |
|---|---|---|
| consequence | the work never happens | a UI is stale for a moment |
| client can recover it? | no — nothing to re-read | yes — `GET /jobs/:id` |
| mechanism it earns | durable outbox row inside the transaction | fire-and-forget publish |

A row per status change would double write volume for data whose only consumer can re-read the
truth. Matching the mechanism to the cost of losing the message is the point; the heavyweight one
everywhere is as wrong as the cheap one everywhere.

Two mechanics that are easy to get wrong:

- **Publish after commit, never inside the transaction.** An event cannot be un-sent, so a publish
  inside a transaction that then rolls back has broadcast a state that never existed. `redrive()`
  runs its transition inside `$transaction`, so publishing lives at the call sites rather than
  inside `JobTransitionService`, where "after commit" would be invisible.
- **A subscribed ioredis connection refuses every other command.** The gateway subscribes on
  `redis.duplicate()` and leaves the shared client alone.

### 9.2 Events

| Event | Payload |
|---|---|
| `job.updated` | `{ id, type, pipelineId, status, attempts, result?, error?, progress?, cancelRequested?, updatedAt }` |

`type` and `pipelineId` are always sent, `pipelineId` `null` outside a pipeline: a pipeline's
batches are created silently, so a client's first word of one is often this event, and with them
it can file the job under its pipeline without fetching it first.

One event, fired on every status transition **and on a progress report**. Separate
`job.succeeded` / `job.failed` events are not worth the client-side branching when `status`
already carries it, and the same argument covers progress: a client's handler replaces its copy of
the job either way, so a second event type would only add a branch.

**Progress emits are throttled to one per job per 500 ms, and the last one always sends.** A
handler chooses how often it reports, and reporting per row would otherwise mean one publish, one
socket frame and one repaint per row — for a bar that repaints 60 times a second at best. Reports
arriving inside a window replace each other rather than queueing, because nobody wants a bar to
replay a backlog. The same window governs the **database write**, since the two are one decision
and splitting them would give a client two different staleness windows to reason about. Only one
write is ever in flight, and the window opens when it **settles**, not when it is sent: a database
slower than the window then slows the writes down, instead of having one queued behind the slow
write every window and replayed as a burst of stale values once it recovers.

The event is built from the row the guarded write returned, never from what the handler reported,
so a progress event cannot describe a state the database does not hold (§9.2a). A refused write
emits nothing.

### 9.3 Delivery guarantee — stated bluntly

**Best-effort. Not guaranteed.** A client that is disconnected during a transition misses that
event permanently; there is no replay buffer in v1.

Therefore: **`GET /jobs/:id` is the reconciliation path**, and the client contract is *on
connect and on reconnect, re-fetch the jobs you care about.* Assertion A7 tests exactly this. A
realtime channel that clients are allowed to treat as authoritative is a correctness bug wearing
a feature's clothes.

**Events can arrive out of order.** Two processes write a job's row — the API on a cancel, the
worker on everything else — and each publishes after its own commit, so a later state's event can
overtake an earlier one. Every event carries `updatedAt`: a client keeps whichever copy is newer
and drops an event older than the one it holds. `updatedAt` is stamped by the writing process's
clock, so between two machines it orders events only as well as their clocks agree, and
`GET /jobs/:id` settles any doubt.

**Emit after commit, never inside the transaction** (§7.8, rule 3).

> **DECISION — D8 · Who emits, and how does the event cross the process boundary?**
>
> **Status: RESOLVED in phase 7.** Trigger was: the first cross-process emission attempt. The
> mechanism depends on how the gateway is deployed, which is not fixed until phase 7.
>
> The transitions happen in the **worker**. The sockets live in the **API**. `server.emit()` from
> the worker reaches nobody.
>
> - **(a) Worker emits via a Redis pub/sub bridge**; the API subscribes and forwards to the room.
>   Lowest latency, explicit, one more moving part.
> - **(b) API subscribes to BullMQ `QueueEvents`.** No custom bridge. But queue events describe
>   *queue* state, not *domain* state — `completed` fires without your `result` in hand, so the
>   API must re-read the row anyway, and states like a guarded no-op transition produce no queue
>   event at all.
> - **(c) An event outbox:** the same transaction that writes the status writes an event row; a
>   publisher emits after commit. Cannot ever emit a state the DB does not have. Most machinery.
>
> **Recommendation:** (a) for phase 7 — it is the honest shape (the worker knows the domain
> event; the API owns the sockets) and it is the same component you will need in phase 11 for
> multi-instance socket.io anyway.
>
> Second API instance (phase 11, not now) additionally needs `@socket.io/redis-adapter` **plus**
> either `transports: ['websocket']` on the client or sticky routing at the proxy. Redis alone is
> not sufficient — the polling handshake will break across instances.
>
> **DECIDED 2026-10-26 — (a), a Redis pub/sub bridge,** at-most-once by design (§9.2a, §9.3).

---

## 10. Nest composition

### 10.1 Two root modules

```
AppModule  (bootstrap: NestFactory.create)
├── ConfigModule.forRoot({ isGlobal: true, validationSchema: apiEnvSchema })
├── LoggerModule.forRootAsync        (nestjs-pino)
├── BullModule.forRootAsync          (connection only — no queue registered at the root)
├── MetricsModule.forRoot('api')     (the registry and HTTP metrics, §12.3)
├── ThrottlerModule.forRootAsync     (the rate limits' counters, §15.2)
├── PrismaModule            (global; exports PrismaService, which builds the pool)
├── RedisModule             (global; exports the ioredis client)
├── AuthModule              → AuthController, AuthService, TokenService, PasswordService
├── JobsModule              → JobsController, JobsService, OutboxRelayService,
│                             PipelinesController, PipelinesService (§6.3e),
│                             JobPublisher (the direct path for both services, §4.5),
│                             QueueMetrics (§12.3)
│    ├── imports JobCoreModule, StorageModule
│    ├── imports ScheduleModule.forRoot()                            // the relay's tick
│    └── imports JobDeliveryModule                                   // PRODUCER ONLY
├── EventsModule            → EventsGateway (+ the bridge subscriber, D8)
├── HealthModule            → Terminus: Postgres + Redis
├── UploadsModule           → UploadsController, UploadsService (signs upload slips)
├── ProductsModule          → ProductsController, ProductsService
├── ApiKeysModule           → ApiKeysController, ApiKeysService (§6.3f)
├── BillingApiModule        → BillingController, BillingService, BillingWebhookController,
│                             BillingWebhookService (BILLING_SPEC B4, B7)
│    ├── imports BillingModule
│    └── imports BullModule.registerQueue relay-billing               // PRODUCER ONLY
└── providers               DatabasePoolMetrics (§12.3);
                            APP_GUARD: JwtAuthGuard, ApiKeyGuard, RateLimitGuard, RolesGuard —
                            in that order, which is the order they run (§10.2); APP_PIPE,
                            APP_FILTER, APP_INTERCEPTOR

WorkerModule  (bootstrap: NestFactory.createApplicationContext)
├── ConfigModule / LoggerModule / PrismaModule   (same modules, worker env schema)
├── MetricsModule.forRoot('worker'), JobMetrics, DatabasePoolMetrics
│                           (served on METRICS_PORT when set, §12.3)
├── JobCoreModule
├── JobDeliveryModule                                               // CONSUMER
├── BullModule.registerQueue relay-billing
├── JobsProcessor           (WorkerHost, relay-jobs)
├── AiJobsProcessor         (WorkerHost, relay-ai: a limiter and low concurrency, §8.4)
├── BillingProcessor, BillingSyncService
│                           (relay-billing: syncs the account a Stripe event names,
│                            BILLING_SPEC B4.4)
├── StrandedJobSweeper      (finishes jobs the queue stopped delivering, §7.6)
└── ImageFolderSweeper      (deletes image folders no product uses, §6.3c)

JobDeliveryModule  (imported by BOTH roots: the job queues, with no processor)
├── BullModule.registerQueue, one per name in `QUEUES` (relay-jobs, relay-ai)
└── JobQueues               (every queue by name, for whatever reads an entry: §8.1)
    A queue added to `QUEUES` is registered in both roots, and JobQueues reaches it.

JobCoreModule  (imported by BOTH roots: the domain, with no queue and no transport)
├── imports RedisModule, StorageModule, ProductsModule, OutboundModule, EnrichmentModule
├── JobTransitionService    (every guarded status transition, §7.3, a pipeline's included)
├── JobHandlerRegistry      (resolves Job.type → handler; refuses to construct if a
│                            submittable type has none, so a gap fails at boot)
├── JobContextFactory       (the context a handler runs with: progress, checkpoints, stop)
├── JobEventsPublisher      (publishes to the D8 bridge)
└── one handler provider per `JOB_TYPES` entry

Leaf modules both roots reach: StorageModule (StorageService, the one S3 client), OutboundModule
(GuardedDownloader, §7.9), EnrichmentModule (`LLM_PROVIDER` → `FakeLlmProvider` or
`ClaudeLlmProvider`, as the setting of the same name says, §6.3d), BillingModule (the plans'
limits, the AI allowance, and `STRIPE_GATEWAY`: null while billing is off, BILLING_SPEC B9).
```

`ProductsModule` reaches the worker through `JobCoreModule` with its controller; in an application
context nothing mounts it, so the worker serves none of the API — only `/metrics`, from a plain
Node server of its own, when `METRICS_PORT` is set.

**`AppModule` must never transitively import `WorkerModule`.** Shared code (Prisma, Redis,
config, the domain services the processor calls) lives in `JobCoreModule`, which both roots
import and which declares no processor and registers no queue. This is §3's rule made
structural.

### 10.2 Global registrations

Registered via **provider tokens**, not `app.useGlobalX(new X())` — the token form goes through
the DI container, so a guard or filter can inject `PrismaService`. The `new X()` form cannot
inject anything, which is discovered the moment a guard needs a DB read.

All of them in `AppModule`, the guards in the order they run:

| Token | Provider |
|---|---|
| `APP_PIPE` | `StandardSchemaValidationPipe` |
| `APP_GUARD` | `JwtAuthGuard` (opt out per-route with `@Public()`). Passes a bearer token that is an API key on to the next |
| `APP_GUARD` | `ApiKeyGuard`: lets in a request whose bearer token is an API key, on a controller marked `@AllowApiKeys()`, with the scope its method needs (§6.3f). Passes a login token on, so either satisfies a route |
| `APP_GUARD` | `RateLimitGuard` (a baseline; a stricter limit per-route with `@RateLimit()`). After the JWT guard, so it counts a signed-in caller by account (§15.2) |
| `APP_GUARD` | `RolesGuard` (a route with `@Roles()` lets in only those roles; one without, everyone the guards before it did). Last, as it reads the role the JWT guard set. Registered with the first admin route, `POST /admin/api-keys/revoke` (§6.3f) |
| `APP_INTERCEPTOR` | `ResponseEnvelopeInterceptor` |
| `APP_FILTER` | `DomainExceptionFilter` |

Request logging — the request id and timing — is pino-http's module middleware, not an
interceptor.

What must run before Nest's own middleware — `trust proxy`, request metrics, the request id,
helmet, CORS, the body parser — the socket's adapter, and the reference at `/docs` (§6.5) are applied by `configureApp()` instead,
from `main.ts` and from the tests that boot `AppModule` alike (§15.2).

### 10.3 Lifecycle order — where it bites

```
middleware → guards → interceptors (pre) → pipes → handler → interceptors (post) → exception filter
```

- **Guards run before pipes.** A guard cannot read a validated body. Ownership checks that need a
  DB read belong in the **service** — not in a guard, and not in the controller.
- **Exception filters do not cover the worker.** An HTTP filter never sees an error thrown inside
  a processor. The worker needs its own error handling, its own logger wiring, and an explicit
  policy for unhandled rejections — with a container restart policy, a crash is a feature; without
  one, it is silent death. **v1: the worker's Docker service uses `restart: unless-stopped`.**
- Nest 12 changed lifecycle-hook ordering to be by component hierarchy level. Nothing here should
  depend on `onModuleInit` order; if something starts to, make it explicit rather than implicit.

### 10.4 Where the files are — written 2026-11-23

A feature is a folder at the top of `src/` holding its module, as Nest lays them out. `src/jobs`
is the one large enough to need folders of its own, one for each question a reader comes with:

```
src/jobs/
├── jobs.module.ts        the API's side: the routes, the outbox relay, the queues' metrics
├── job-core.module.ts    what both processes run: the engine and every handler (§10.1)
├── jobs.schema.ts        the contract: the job types, their payloads, the request shapes
├── api/                  a request becomes a job: controller, service, idempotency, caps
├── engine/               how any job runs: handler base, registry, context, transitions
├── delivery/             how a job reaches a worker: the queues, the outbox relay, metrics
├── events/               what a job's change publishes for the socket (D8)
└── handlers/<type>/      one folder per job type: its handler and the helpers only it uses
```

**Imports point one way.** `api/` may use `engine/`, `delivery/` and `events/`. Of `src/jobs`, a
handler uses only `engine/` and `jobs.schema.ts`: never `api/`, never another handler. Only
`jobs.module.ts` imports `api/`, and the worker never loads that module. A new job type is an option
in `jobs.schema.ts`, a folder under `handlers/` and an entry in `job-core.module.ts`'s `HANDLERS`.
One that calls the language model also goes in `AI_TYPES` (`delivery/job-queue.ts`), for the
queue whose limiter a 429 pauses: on `relay-jobs` the 429 is an ordinary failure. One that costs
money or holds a shared queue gets a cap in `UNFINISHED_CAPS` (`api/unfinished-caps.ts`, D32).

**No repository layer.** Services call Prisma themselves. Prisma's client is already the typed data
access a repository would wrap, and what this system guarantees lives in the queries: the lease in
each `WHERE` (§5.3, §7.3), the conditional `updateMany`, the outbox row written in the job's
transaction (§4.5). A repository would pass each call through unchanged or hide those conditions
behind a name, and threading a transaction through it is a parameter on every method. Where the
discipline a repository brings pays, it is already there: every write to a job's status goes through
`JobTransitionService`, and every write to a product through `ProductsService`. The tests that prove
the guarantees run on a real Postgres (§15.1), so nothing needs the database swapped out. An
interface stands where something really is swapped: `LLM_PROVIDER`, a fake model now and a real one
later (§6.3d). Revisit when a second store holds jobs.

---

## 11. Configuration

Validated at boot with a Zod schema through `@nestjs/config` (v12 accepts Standard Schema
validators directly — no Joi). **Misconfiguration crashes startup, never a request at 3am.**
`process.env` is read through `ConfigService`, with two exceptions, each read as its module
loads, before Nest exists: the worker's processor options (`WORKER_CONCURRENCY`,
`AI_WORKER_CONCURRENCY`, `AI_QUEUE_LIMIT_*`), and `TEST_JOB_TYPES`, which decides the schema a
`POST /jobs` decorator is handed. That is why `main.ts` and `worker.ts` load `.env` first (§8.4).
A config loader that fed only `ConfigService` would leave those on their defaults.

| Variable | Type | API | Worker | Notes |
|---|---|---|---|---|
| `NODE_ENV` | enum | ✓ | ✓ | |
| `PORT` | int | ✓ | — | |
| `DATABASE_URL` | url | ✓ | ✓ | |
| `DATABASE_POOL_MAX` | int 1–100 | ✓ | ✓ | Default 10, pg's own. Connections this process may hold; the API's and every worker's together must stay under Postgres's `max_connections`, 100 by default |
| `REDIS_URL` | url | ✓ | ✓ | |
| `JWT_ACCESS_SECRET` | str ≥32 | ✓ | — | |
| `JWT_REFRESH_SECRET` | str ≥32 | ✓ | — | The worker mints no tokens |
| `ACCESS_TOKEN_TTL` | duration | ✓ | — | Default `15m` |
| `REFRESH_TOKEN_TTL` | duration | ✓ | — | Default `30d` |
| `WORKER_CONCURRENCY` | int | — | ✓ | Default 5 |
| `AI_WORKER_CONCURRENCY` | int 1–20 | — | ✓ | Default 2. `relay-ai` jobs at once per worker (§8.4) |
| `AI_QUEUE_LIMIT_MAX` | int ≥1 | — | ✓ | Default 20. `relay-ai` jobs that may start per window, across every worker |
| `AI_QUEUE_LIMIT_DURATION_MS` | int ≥100 | — | ✓ | Default 60000. The window |
| `RELAY_SWEEP_INTERVAL_MS` | int ≥1000 | — | ✓ | Default 60000. The stranded-job sweep (§7.6) |
| `RELAY_FAULT_AFTER_COMMIT` | bool | ✓ | — | Tests only (A6). Default `false` |
| `RELAY_FAULT_SKIP_ABANDON` | bool | — | ✓ | Tests only (A5d). Default `false` |
| `RELAY_FAULT_AFTER_FAN_OUT` | bool | — | ✓ | Tests only (A23): fails the first attempt of every job that fans out — the import, and an image batch handing its products on — right after its fan-out commits. Default `false` |
| `FAKE_LLM_DIRECTIVES` | bool | ✓ | ✓ | Tests only: the fake model obeys `[llm:…]` in product names (§6.3d). Default `false`; never in production |
| `TEST_JOB_TYPES` | bool | ✓ | ✓ | Tests and the load box only: `POST /jobs` takes `MOCK` and `CHARGE` (§2). Default `false`; never in production. Read as `jobs.schema.ts` loads, since the submit's schema is a decorator's, so each entry point loads `.env` first |
| `LLM_PROVIDER` | `fake` \| `claude` | ✓ | ✓ | Default `fake`. Which model answers `ai.enrich` (§6.3d). The API reads it only because it builds every handler; it never asks the model. Forced to `fake` in every test tier |
| `LLM_MODEL` | enum | ✓ | ✓ | Default `claude-sonnet-5-5`; or `claude-opus-5-5`, `claude-haiku-5-5`. A model without a known price is refused |
| `ANTHROPIC_API_KEY` | str? | — | ✓ | Required with `LLM_PROVIDER=claude`; blank reads as unset. Every request is billed to it (D33) |
| `AI_DAILY_BUDGET_USD` | number? | — | ✓ | Required with `LLM_PROVIDER=claude`; blank reads as unset, which caps nothing. What the whole server may spend on the model in a UTC day, checked before every request ([BILLING_SPEC](BILLING_SPEC.md) B6) |
| `LOG_LEVEL` | enum | ✓ | ✓ | |
| `CORS_ORIGINS` | csv | ✓ | — | The origins a browser may call from, over HTTP and the socket alike. Empty: none (§15.2) |
| `TRUST_PROXY` | hops or csv? | ✓ | — | The proxy whose `X-Forwarded-For` names the client: a hop count, or its addresses (`loopback`, `linklocal`, `uniquelocal`, an address, `address/bits`). Unset, blank or `false`: none, and the address is the connection's. `true` is refused, and so is an entry Express could not read, by name, before the API starts (§15.2) |
| `RATE_LIMITS` | bool | ✓ | — | Default `true`. `false` only in the test tiers, which register every account from one address |
| `API_KEYS_ENABLED` | bool | ✓ | — | Default `true`. `false` turns every API key off: none is made, none authenticates. Read at boot (§6.3f) |
| `STRIPE_SECRET_KEY` | str? | ✓ | ✓ | Unset or blank turns billing off. A test-mode key (`sk_test_`, `rk_test_`) even on the live server; any other is refused at boot, since a live key would charge real cards ([BILLING_SPEC](BILLING_SPEC.md) B1, B8) |
| `STRIPE_PRICE_PRO` | str? | ✓ | ✓ | Required with the key: the Pro price's id. Not secret |
| `BILLING_RETURN_URL` | url? | ✓ | — | Required with the key: the dashboard page Checkout and the Portal return to, with `?checkout=success`, `?checkout=cancelled` or `?portal=closed` |
| `STRIPE_WEBHOOK_SECRET` | str? | ✓ | — | Required with the key: the webhook endpoint's signing secret, `whsec_…` (BILLING_SPEC B4.3) |
| `ARGONID_TIME_COST` / `ARGONID_MEMORY_COST` | int | ✓ | — | Defaults `2` and `19456` (KiB): OWASP's minimum for Argon2id. Every registration and login pays it, so raise them as far as the host's latency allows, never lower |
| `AWS_REGION` | str | ✓ | ✓ | The bucket's region (D29) |
| `S3_BUCKET` | str | ✓ | ✓ | The dev bucket locally and in CI, the prod bucket when deployed |
| `S3_ENDPOINT` | url? | ✓ | ✓ | Only for an S3-compatible emulator; unset for AWS |
| `METRICS_PORT` | int? | ✓ | ✓ | Unset: the process serves no metrics. Set per process — an API and a worker on one host need two (§12.3) |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | str | ✓ | ✓ | Read by the AWS SDK itself, not by the config schema, so a host with a role needs neither. Resolved at boot, so a missing key fails startup |

**The two processes deliberately do not share a config surface.** The worker holding JWT secrets
it never uses is needless blast radius. One schema, two required-sets.

---

## 12. Observability and health

### 12.1 Logging

`nestjs-pino`, structured JSON, silent in tests.

**The correlation id must cross the process boundary.** A request id that stops at the API makes
submit and processing unjoinable in logs — which is precisely the moment you need them joined.
The path: request id → `Job.correlationId` → queue message (§8.3) → the worker's log context for
that run.

Fields on every line about a job, in both processes: `correlationId`. In the worker, `jobId` too,
and `jobType` and `attempt` once the attempt has claimed the job. Built in 8.7 (§15.2), proven by
A28.

### 12.2 Health

| Endpoint | Semantics | On failure |
|---|---|---|
| `/health` | Liveness — the process is up. No dependency checks | Restart the container |
| `/ready` | Readiness — Postgres and Redis reachable *now* | Stop routing traffic; do **not** restart |

Conflating them means a database blip pointlessly restarts every instance instead of pulling them
out of rotation.

`@nestjs/terminus` ships a `PrismaHealthIndicator`. It ships **no first-party Redis indicator** —
either `MicroserviceHealthIndicator` with `Transport.REDIS` (which pulls in
`@nestjs/microservices`) or a small custom indicator running `PING`. **v1: a custom indicator** —
it is ~15 lines and avoids a dependency added purely for a health check.

### 12.3 Metrics

Each process serves `GET /metrics` in Prometheus's text format on `METRICS_PORT` — its own port,
never the API's — and serves nothing when it is unset. Every series carries `role` (`api` or
`worker`), and each process also exports Node's runtime metrics: event-loop lag, heap, CPU, GC.

| Metric | From | What it is |
|---|---|---|
| `relay_job_attempt_duration_seconds{type, outcome}` | worker | A histogram of every claimed attempt, from its claim to its outcome. `outcome` is `succeeded`, `retrying`, `dead_lettered`, `cancelled`, `handed_back` (stopped for a shutdown, uncounted), `rate_limited` (refused by a busy service; the queue waits, uncounted the first 20 times a delivery), `superseded` (another attempt had taken the job over) or `unrecorded` (the outcome could not be written; the queue delivers the job again) |
| `relay_queue_depth{queue,state}` | API | Unfinished jobs by queue and where they wait: `outbox` (committed, not yet queued), `waiting`, `prioritized`, `delayed`, `active`. Read when scraped |
| `relay_dead_letters{type}` | API | Dead-lettered jobs nobody has re-driven, every type listed. Read when scraped |
| `relay_db_pool_connections{state}` | both | This process's database connections: `busy`, a query holds it, or `idle`. Read when scraped |
| `relay_db_pool_waiting` | both | Queries in this process waiting for a connection because every one is busy: the pool, not Postgres, is the limit. Read when scraped |
| `relay_http_request_duration_seconds{method, route, status}` | API | A histogram of every response, from the first middleware. `route` is the matched pattern (`/jobs/:id`), or `unmatched` for a `404` or a body the parser refused |

The failure rate is computed by Prometheus from the histogram's count, not exported:

```
sum(rate(relay_job_attempt_duration_seconds_count{outcome=~"retrying|dead_lettered"}[5m]))
  / sum(rate(relay_job_attempt_duration_seconds_count[5m]))
```

---

## 13. Tooling and versions

Verified 2026-09-01 against the official NestJS, BullMQ, and Prisma documentation.

### 13.1 Runtime

| | Choice | Note |
|---|---|---|
| Runtime | **Node 24 LTS** in Docker (`node:24.22.3-slim`) and CI | The host has Node 26.4.0, which Nest 12 supports — but 26 is not LTS until Oct 2026 and native deps (`argon2`) lag a major. Pin 24 in the image so container and CI never drift from each other. |
| Package manager | npm | |
| Module format | **ESM** | Nest 12 core packages are ESM-only. Set `"type": "module"` and matching tsconfig from day one — retrofitting this later is genuinely painful. |

### 13.2 Dependencies — current, verified

| Package | Version | Note |
|---|---|---|
| `@nestjs/core`, `@nestjs/common` | 12.x | ESM-only |
| `@nestjs/cli` | 12.x | Not installed globally on this machine — use `npx` |
| `@nestjs/config` | 12.x | Accepts Standard Schema (Zod) validators |
| `@nestjs/bullmq` + `bullmq` | 12.x / 6.x | **Not** `@nestjs/bull` — Bull is in maintenance |
| `@nestjs/websockets` + `@nestjs/platform-socket.io` | 12.x | Bundles socket.io 4.8.x |
| `@nestjs/terminus` | 12.x | |
| `@nestjs/schedule` | 12.x | Hosts the outbox relay's tick. The stranded-job sweep keeps a plain timer: the registry stops its timers only after Prisma has disconnected (§7.6) |
| `prisma` / `@prisma/client` | 7.x | |
| `@prisma/adapter-pg` | 7.x | Driver adapter |
| `@aws-sdk/client-s3`, `@aws-sdk/s3-presigned-post`, `@aws-sdk/s3-request-presigner` | 3.x | S3 client, the presigned POST for uploads, the presigned GET for downloads (D29) |
| `@aws-sdk/lib-storage` | 3.x | `Upload`: streams a body of unknown length to S3 in parts — the error report, the image sizes |
| `csv-parse` / `csv-stringify` | 7.x / 6.x | The import's streaming reader and its error report's writer (§6.3b) |
| `sharp` | 0.35.x | Renders the image sizes (§6.3c) |
| `@anthropic-ai/sdk` | 1.x | The Claude provider (§6.3d). Its own retries are off: the queue handles a 429, the job's attempts everything else |
| `stripe` | 23.x | Billing (BILLING_SPEC). Each major pins the Stripe API version it speaks; its own retries are off, and the queue retries a sync |
| `ipaddr.js` | 2.x | Classifies a resolved address as public or not, for the guarded downloader (§7.9) |
| `zod` | 4.x | |
| `nestjs-pino` + `pino` + `pino-http` | 5.x / 10.x / 11.x | pino 10 is required by nestjs-pino 5 |
| `helmet` | 8.x | Security headers on every response (§15.2) |
| `@nestjs/throttler` | 6.7.x | Rate limits, with its in-memory storage (§15.2) |
| `@nestjs/swagger` | 12.1.x | The API reference (§6.5). Reads a route's Standard Schema itself, so Zod needs no adapter. Its UI files pull in `@scarf/scarf`, whose install script phones home; npm's script allowlist leaves it unrun |
| `@prometheus-io/client` | 0.16.x | The metrics registry (§12.3). Formerly `prom-client`, renamed when the Prometheus project adopted it |
| `argon2` | latest | `Bun.password` does not exist on Node |
| `ioredis` | latest | Now an **optional** peer of BullMQ v6, so declare it explicitly |
| `vitest` | latest | **Not Jest** — see below |

### 13.3 Four things that changed recently

Recent releases changed the following. Documentation predating them is misleading:

1. **Vitest, not Jest.** Newly generated Nest projects use Vitest by default. `@nestjs/testing`
   is unchanged (`Test.createTestingModule`, `.overrideProvider`, `.createNestApplication()`,
   Supertest for e2e) — only the runner differs.
2. **Zod validation is first-party.** Nest 12 ships `StandardSchemaValidationPipe` in
   `@nestjs/common`. `nestjs-zod@5.5.0` declares peers of `@nestjs/common` ^10||^11 — **no Nest 12
   range** — so it is now the higher-friction path and would need peer overrides. Use the
   first-party pipe.
3. **BullMQ v6 breaking changes** vs v5: high-level classes no longer
   expose Redis internals (`Queue#client` etc. removed); ioredis is an optional peer; the legacy
   repeatable-jobs API is replaced by **Job Schedulers**; the `paused` job state was removed;
   `Job#discard()` is replaced by `UnrecoverableError`; `Worker#resume()` is now async.
4. **Prisma's generator changed.** `prisma-client-js` is deprecated in favour of the
   `prisma-client` generator, `output` is now **required**, and there is no more magic generation
   into `node_modules`. `provider = "prisma-client-js"` + `import from '@prisma/client'` is stale.

### 13.4 Local stack

`docker compose`: `postgres:17`, `redis:7`, with healthchecks so `depends_on` waits for actual
readiness rather than container start. App and worker are the same image with different commands.
The load tests' box is a second project, `load/compose.yml`, with k6 `grafana/k6:2.4.0` (§15.3).

**Object storage is not in compose — it is a real S3 bucket (D29).** Once per developer, as an IAM
admin user (never the root user):

1. A bucket in the chosen region: ACLs disabled, Block Public Access on, SSE-S3, versioning off,
   and lifecycle rules **scoped by prefix**, because `products/` holds product images that must
   not expire: `uploads/` and `reports/` expire after 7 days, `fixtures/` (written by the tests)
   after 1, and incomplete multipart uploads are aborted after 1 day across the bucket. The tests
   that make product images delete their own account's `products/` folder when they finish
   (`test/support/product-images.ts`), since no rule ever will; in a running system the worker's
   sweep deletes the folders no product uses (§6.3c).

   A **CORS rule** too, once a browser uploads (the dashboard, PG): S3 answers a presigned POST
   from another origin only if the bucket allows it. Scripts and the tests need none, which is why
   nothing has failed without it.

   ```json
   [{ "AllowedOrigins": ["<the dashboard's origin>"], "AllowedMethods": ["POST"],
      "AllowedHeaders": ["*"], "MaxAgeSeconds": 3000 }]
   ```

   Downloads need no rule: a report link is navigated to, and an `<img>` loads cross-origin as it
   is.
2. An IAM user for the app — no console access, no group — with one inline policy:

   ```json
   { "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
         "Resource": "arn:aws:s3:::<bucket>/*" },
       { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::<bucket>" } ] }
   ```

   Objects and the bucket are separate resources: `/*` is every object, the bare ARN is the bucket
   itself, which `ListBucket` acts on — and without which a missing object reads as `403`, not `404`.
3. An access key for that user into `.env` (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`), with
   `AWS_REGION` and `S3_BUCKET`. CI reads the bucket and the key pair from repository secrets,
   and only on the two test steps that reach S3 — every step runs code from `node_modules`, and
   `npm ci` runs install scripts. The region is not a secret; `ci.yml` sets it.
4. A **cost budget** on the AWS account (D32) — what notices abuse spread across many accounts,
   which no per-account cap can. Billing and Cost Management → Budgets → Create budget →
   *Customize* → *Cost budget*: monthly, alerting by email at $5 — the project's account is set this
   way (2026-11-19). An IAM user sees Billing only once the root user has turned on
   *IAM user and role access to Billing information* in the account settings. Budgets read cost
   data a few times a day, so an alert arrives hours after the spend, not minutes.

**After pulling a change that touches `prisma/`:**

```
npm run db:migrate          # prisma migrate deploy — applies committed migrations
npm run db:generate:client  # src/generated/ is gitignored, so the client is rebuilt locally
```

Neither is optional and neither is automatic. Skipping the first fails at runtime with
`column "…" does not exist`; skipping the second fails to typecheck, because the generated client
has no such field. `db:migrate:dev` is the authoring command — it writes a new migration from a
schema edit — and is never what you want for someone else's change.

---

## 14. Verification plan

Each assertion names the query that decides pass/fail. **An assertion without a deciding query is
a wish.**

These are the system-level invariants. They are distinct from ordinary unit, integration and e2e
coverage, which is written alongside the code it covers in every phase — not deferred to phase 9.
Phase 9 builds the shared harness and CI and turns A1–A7 from manual procedures into automated
cases.

| # | Assertion | Deciding check | Phase |
|---|---|---|---|
| **A1** | **Duplicate submit creates one job.** Fire M concurrent `POST /jobs` with the same key | `SELECT count(*) FROM "Job" WHERE "userId"=$1 AND "idempotencyKey"=$2` **= 1**; every response is `202` with the same `id`; `SELECT count(*) FROM "SideEffect"` **= 1** | 6 |
| **A2** | **No lost work.** Submit N jobs, N distinct keys | After drain: terminal jobs **= N**, and `SELECT count(*) FROM "Job" WHERE status IN ('QUEUED','RUNNING')` **= 0** | 5 |
| **A3** | **Crash mid-job — the headline test.** Submit N; `SIGKILL` the worker while jobs are `RUNNING`; restart | Terminal jobs **= N** *and* `SELECT count(*) FROM "SideEffect"` **= N** — not N + in-flight. **Fails if §7.1's effect guard was skipped** | 6 |
| **A3b** | **A stale worker must not write over the live one.** Freeze a worker mid-handler, let the stalled checker hand its jobs to a second worker, then thaw the first | Every job terminal and `SELECT count(*) FROM "Job" WHERE status NOT IN ('SUCCEEDED','DEAD_LETTERED')` **= 0**. **Inconclusive unless the log shows refused stale writes** — otherwise the interleaving never happened | 6 |
| **A3c** | **A worker from a job's previous life must not write over its next.** Freeze a worker holding a job's first claim; let the job be abandoned, re-driven and claimed again — as attempt 1, since a re-drive resets the budget — then thaw the first | The frozen worker's finish is **refused** (its log says it no longer owns the job) while the new life is still `RUNNING`; the job ends `SUCCEEDED` with `attempts = 1` and `lease = 3`. Fails if the token is a counter a re-drive resets | 6 |
| **A3d** | **A charge whose money moved never ends `CANCELLED`.** The owner cancels after the ledger row is in, the worker is killed, and the redelivery finds the request | `status = 'SUCCEEDED'`, `result.deduplicated = true`, one ledger row. With the mark removed it ends `CANCELLED` beside its ledger row; with the guard removed Postgres refuses the write (§5.2) | PA |
| **A5b** | **A job the queue abandons still terminates.** Stall a job past `maxStalledCount` so `process()` is never called again | `status = 'DEAD_LETTERED'` with `error->>'code' = 'DELIVERY_ABANDONED'`, exactly 2 deliveries against a budget of 5, and a re-drive that is *observed to be delivered* — a `202` alone is not evidence (§7.5a) | 6 |
| **A5c** | **A filtered bulk re-drive revives exactly the matching dead letters.** Dead-letter jobs under two error codes; re-drive one code with `limit` below the match count | Calls return `{ redriven, remaining }` until `remaining = 0`; every match ends `SUCCEEDED` with `attempts = 1`, its outbox row published **by the relay** (`Outbox.attempts = 1`); every non-match is untouched and has no outbox row | PA |
| **A5e** | **A deploy hands a running job back.** `SIGTERM` to a worker mid-way through an image batch, then a second worker | The worker exits in about a second; the product in hand when the signal came reaches `READY`; the job is `QUEUED` at `attempts = 0`, then `SUCCEEDED` at `attempts = 1` on the second worker; the first worker's log holds no retry and no closed connection (§7.6a) | PC |
| **A5d** | **An abandonment the `failed` event loses is still finalised.** A5b's two stalls, with the worker that hears the `failed` event dropping it | `status = 'DEAD_LETTERED'`, `error->>'code' = 'DELIVERY_ABANDONED'`, and the worker's log shows the sweep finished it **and not the event** — otherwise the event path passing would look the same | 6 |
| **A4** | **Redelivery of a succeeded job is a no-op.** Force redelivery of a `SUCCEEDED` job | `SUCCEEDED → RUNNING` never occurs; `SideEffect` count unchanged; the guarded update returns count `0` | 6 |
| **A5** | **A poison job dead-letters exactly once.** Submit a job that always fails; separately, queue one whose payload can never parse | `attempts = maxAttempts`; exactly one `DEAD_LETTERED` row; `error` populated; it never returns to `QUEUED` without an explicit re-drive. The unparseable one dead-letters on attempt 1 with `TERMINAL_FAILURE`, its budget unspent | 6 |
| **A6** | **The enqueue gap is real.** With a fault injected between commit and enqueue | A `QUEUED` job exists with no queue entry — i.e. **prove the hole exists in the v1 design**. After the outbox lands, the same test must show the job eventually runs | 6 |
| **A7** | **Realtime reconciles.** Disconnect a client mid-processing, reconnect after completion | The client's state from `GET /jobs/:id` equals the terminal state — a missed WS event never leaves a client permanently wrong | 7 |
| **A8** | **No status disagreement.** Only applicable if D4 chose "both" | After drain, no job's Redis-side state contradicts its Postgres state. **If this test cannot be written, D4 must be "Postgres only"** | 5 |
| **A9** | **Holds under load.** V virtual users for T minutes, one worker killed mid-run | A2 and A3 still hold. Record p95 submit latency, throughput, max queue depth, drain time — **name the numeric targets before running**, or the result is unfalsifiable | 10 |
| **A10** | **No side effect inside a transaction.** Enforced by review, not code — the `relay-reviewer` agent's checklist | Grep every `$transaction` block: it may write the ledger row, never perform the effect. The one exception is the two Stripe calls under the account's lock (§7.8) | ongoing |
| **A11** | **A cancelled job stops at a safe point.** Cancel a job mid-batch | `status = 'CANCELLED'`; effects committed **= batches completed before the flag was seen**, never a partial batch; cancelling an already-finished job is a no-op, not a status change. *In PA the per-step effect is the progress report; the ledger-count form needs batched effects and is asserted with the CSV import (PB)* | PA |
| **A12** | **Progress cannot go backwards or be forged.** Report progress from a stale attempt | The stale write matches 0 rows; `progress.processed` is monotonic for the life of one submission. An operator re-drive clears it and the count starts again (D25) | PA |
| **A12b** | **Progress is rate-limited, and the last value still lands.** Report 60 times across 3s, and 100 times as fast as the handler can (about 200 ms, inside one 500 ms window) | Events carrying `progress` are **> 1 and < 20**, not ~60; and the stored value equals the final report in both cases. The second case lands entirely inside one window, so only the processor's flush gets it out; a run slower than the window is reported skipped (inconclusive), since the window's timer may then have sent the last value | PA |
| **A13** | **A large import does not grow with the file.** In one worker, after a full-size warm-up, import 2 000 and then 20 000 rows of about 2 KB each (4 MB and 39 MB), over the same 5 000 products: the store's limit (D32), so the larger file names each four times | The worker's **live memory** — heap and buffers after a forced full collection, read by a probe loaded into it — peaks **less than 18 MB** higher for the large file: half the files' difference, so a worker holding even half of it fails. Measured +2.3 and +2.7 MB; a worker that buffers the file reads +62 MB | PB |
| **A14** | **An interrupted import resumes.** `SIGKILL` mid-import, restart | `SELECT count(*) FROM "Product" WHERE "userId"=$1` **= valid rows in the file**, with no duplicate `sku`; the resumed run starts from the checkpoint, not from row 0 | PB |
| **A15** | **The same file twice is one import.** Submit the same file with the same key | One `Job` row; the second response is the first job; product count unchanged | PB |
| **A16** | **A hostile image URL reaches nothing private.** `http://localhost`, `http://169.254.169.254`, and a public DNS name resolving to a private address | All three rejected **after resolution, before connect**; the product fails, the batch does not | PC |
| **A17** | **A permanent error does not burn the budget.** One batch: an image, a 404, a page, undecodable bytes, the metadata address | `attempts = 1` at `SUCCEEDED`; the four products `FAILED`, each with its reason; no backoff was waited (D31) | PC |
| **A18** | **Image batches do not self-stall.** Five batches of 20 of the heaviest image the limits allow, at the worker's concurrency of 5, timed by a probe inside the real worker | Zero `stalled` events and every product `READY`; event-loop delay and Redis round trip under 1 s, against the 15 s a renewal may be late. All five batches running at one moment, read from the jobs' `startedAt` and `finishedAt` (one fewer per batch retried after a failed download), so the load was the concurrency's: at a concurrency of 2 it fails, 2 at once. A single 40 s main-thread freeze fails it with 5 stalls (D10) | PC |
| **A19** | **LLM output is untrusted input.** The fake model answers one batch with a category outside the list, an SEO title past its length and an SEO description holding a link the product's text does not give, and another with cut-off JSON, the corrective request included | Both jobs `SUCCEEDED` on attempt 1. Nothing is written for those products: `enrichmentStatus = 'FAILED'` with the reason, no category, no tags, and the reason shown in `GET /products`; the other product in the batch is `READY`. No `category` in the table is outside the list, no SEO title is too long, and no SEO description holds the link | PD, PK |
| **A20** | **Rate limits slow the queue, not the jobs.** 4 `ai.enrich` jobs of one attempt each, queued before a worker running one at a time; the fake model answers the first with a 429 and a `Retry-After` of 1 s | Every job `SUCCEEDED` at `attempts = 1`, every product `READY`. No job started within the second after the 429, and every one within 3 s of it: the queue waited as long as the provider asked, not a limiter window. The busy job ran again first | PD |
| **A21** | **Re-enrichment of unchanged products is free.** Enrich 3 products, enrich them again, then once more after one product's description changed | Every job `SUCCEEDED`. The worker's log holds one request to the model for the first job, **none** for the second, with `alreadyReady = 3`, and one about 1 product for the third. `modelUsage` shows the first job's cost, the second's as zero, and the third's below the first's | PD |
| **A22** | **A failed child does not fail the pipeline.** A 45-product pipeline whose second enrichment batch finds the model down (`[llm:down]`) through every attempt; then the model is back and the batch is re-driven | The batch `DEAD_LETTERED` with `ATTEMPTS_EXHAUSTED`, its 20 products unenriched; its two siblings `SUCCEEDED`. The pipeline `COMPLETED_WITH_ERRORS`, `failedChildren = 1`, the summary counting 25 enriched; every job in a job status. The re-drive `SUCCEEDED` and every product is `READY`, while the pipeline row is unchanged and still has one finalize job | PE |
| **A23** | **The fan-out is idempotent.** A pipeline's import, and then its image batch, each fail their first attempt right after their fan-out commits (`RELAY_FAULT_AFTER_FAN_OUT`), so each retry fans out again. Five products without an image, forty with one | Both `SUCCEEDED` on attempt 2; one `Job` row per batch — `enrich:0` and `images:0` from the import, `images:0:enrich:0` and `:1` from the image batch — each with one outbox row; neither retry wrote any; `pendingChildren` raised once for each batch | PE, PK |
| **A24** | **The parent cannot be lost.** The API — whose relay is the only thing that enqueues a row a worker wrote — is stopped while the pipeline's last batch waits on the model (`[llm:slow]`); the worker is killed as soon as that batch finishes; both are started again. That batch is one the pipeline's image batch handed on (`images:0:enrich:0`), two steps from the import | While both were down, the finalize job and its outbox row were already there, unpublished. Then the relay publishes it (`attempts = 1`), it succeeds on attempt 1, and the pipeline is `COMPLETED` with one finalize job | PE |
| **A25** | **Revocation is immediate.** A key reads `/jobs`; its owner revokes it; the key is used again at once, to read and to submit | Both later requests `401` from the same API process, never restarted; no job was made. A cached answer fails it | PF |
| **A26** | **A key's plaintext exists nowhere.** Make a key and use it through both processes — a submit the worker runs, then a read — with JSON logs | The key's requests are logged under its `apiKeyId` with `Authorization` redacted, and the secret part is in neither process's log. Every textual column of every table is searched for it: none holds it; `ApiKey` holds the prefix and the SHA-256 | PF |
| **A27** | **The backlog can be watched.** Submit 20 jobs with no worker running, then start one | Scraped from the API's own metrics port, `relay_queue_depth` rises by 20 and falls back to where it began; the worker's `relay_job_attempt_duration_seconds_count{outcome="succeeded"}` reaches 20. A job dead-lettered after it raises `relay_dead_letters` and counts as `dead_lettered` on the worker. Each process reports its own database pool | 8 |
| **A28** | **A job's story is found by one id.** Under a chosen `X-Request-Id`, submit a job that fails twice, then re-drive it under another; and one that succeeds. Both processes log JSON, as in production | Under the submit's id: the API's lines for the submit, and every worker line of both attempts, the handler's included, each naming the job, its type and its attempt, ending in the dead letter. No line about the job is without it. The re-drive's runs are under the re-drive's id, none under the submit's. A succeeded job's lines end in one saying so | 8 |
| **A29** | **A provider's rate limit slows only its own jobs.** The AI queue limited to 1 job a second; 4 `ai.enrich` jobs, then 3 `MOCK` jobs, queued before the worker starts | Every job `SUCCEEDED`, and every `ai.enrich` outbox row names `relay-ai`. The `ai.enrich` jobs were let go at least a window apart, timed by BullMQ's `processedOn` as each became active: a claim's `startedAt` adds the worker's latency, and the first after a start pays its cold start; every `MOCK` job finished before the second `ai.enrich` job started | PD |

**A6 is written to fail against the phase-5 design.** The commit-then-enqueue gap is a knowingly
accepted risk; A6 quantifies it rather than leaving it undocumented.

---

## 15. Phases 8–11 — objectives fixed, detail deferred

In scope for v1. Their objectives and exit criteria are fixed below; the detailed design is
written at the start of each phase, because each depends on measurements that do not exist yet.
Specifying them now would produce prose that is wrong by the time it is used.

| Phase | Objective | Exit criterion | Detail written |
|---|---|---|---|
| **8 · Observability & hardening** | Prometheus `/metrics` from both processes: queue depth, duration histogram, failure rate, dead-letter count. Rate limiting, per-account caps on S3-backed work (D32), `trust proxy`, helmet, CORS allowlist, body limits. Dead-letter inspection and re-drive | Queue depth observably rises and drains under load; one job's full story is retrievable from logs by `correlationId` alone | **§15.2** |
| **9 · Test harness & CI** | The shared harness, fixtures and CI — **not** the tests themselves, which are written with the code throughout (§14). A1–A7 become automated cases including process kill/restart | `npm run test:all` reproduces every reliability assertion with no manual steps; CI green from a clean checkout | **§15.1** |
| **10 · Load** | k6 scenarios and A9 under sustained load with ≥2 workers. Numeric targets fixed **before** the run | Targets met or the gap documented; D6a closed with measurements attached, D10's repeated on the target host | **§15.3** |
| **11 · Deploy** | One VPS: Docker running API + worker, Caddy for auto-HTTPS, `ufw`, Postgres beside them (D35, was managed), restart policies, migrations as a release step. Multi-instance socket.io (D13) becomes real here | HTTPS on a real domain; a reboot restores both processes unattended; a restore from backup has been rehearsed | **§15.4** |

**Note for phase 8:** `@nestjs/throttler` 6.5.0 declares peers stopping at Nest 11. Re-verify its
support at that point rather than pinning the assumption now. **Re-verified 2026-11-12:** 6.7.1
declares Nest 12 (§15.2).

### 15.1 Test tiers — written 2026-10-26

Three tiers, separated by what infrastructure each one needs:

| tier | command | infrastructure | covers |
|---|---|---|---|
| unit | `npm test` | none | schemas, pure logic, services with DI swaps |
| integration | `npm run test:integration` | Postgres, Redis, the S3 dev bucket, app in-process | the request contract: validation, auth, tenant scoping — and the database-level guards a Prisma filter can silently get wrong |
| assertions | `npm run test:assertions` | Postgres, Redis, the S3 dev bucket; API and worker as **OS processes** | A1–A7, A12, and the later assertions as their phases land |

The third tier exists because A3, A3b and A5b `SIGKILL` and `SIGSTOP` a worker. The point of those
assertions is that the process dies *without running any cleanup*, which nothing in-process can
simulate. `test/harness/relay-harness.ts` owns the children; Postgres is reached through Prisma and
Redis through ioredis, so assertions read typed rows instead of parsing `docker exec psql` output.

`RELAY_WORKER_CPUSET` (`0,1`, say) starts each worker in a container instead: the load box's image,
`relay-api:load`, pinned to those cores, the host's Postgres and Redis reached through Docker's
gateway, credentials passed by name only. Signals go to the container, so a `SIGKILL` still kills
the worker and not just the docker CLI. That is how A18 ran on two cores (10.6b); the image is
built by `docker compose -f load/compose.yml build api` first.

**Tests wait for conditions, never for durations.** `waitUntil` replaced every `sleep`. A3 used to
sleep and then report `INCONCLUSIVE` when no job happened to be mid-charge; it now waits until all
six provably are, so the vacuous case is a precondition rather than an outcome to detect. Where
a run cannot be made to prove its claim, the case is **skipped as inconclusive**, never passed:
A12b's flush case proves the flush only when the job ran inside one progress window, which it
reads from the job's own `startedAt` and `finishedAt`.

**Integration specs share their setup.** `test/support/db.ts` builds the Nest module — always under
the worker's env schema — and writes throwaway users and job rows; `test/support/http.ts` starts the
app and registers accounts over HTTP through `trackedAccounts`, which deletes them all in one call,
and `test/support/upload-form.ts` uploads a file through a slip (`uploadCsv`). Every spec deletes
the users it made, and the assertion harness deletes the accounts `signUp()` made when it stops.

Four traps found while building it, each of which had made a test lie:

- **Processes must be reaped, not merely signalled.** `child.killed` records that *a* signal was
  sent, not that the process died, so testing it suppressed the `SIGKILL` following a `SIGCONT`.
  Survivors kept consuming jobs from the shared queue and the resulting failures looked like queue
  bugs. Cleanup awaits the real `exit`, each harness binds its own port, and a `globalSetup`
  **reports** strays rather than killing processes it did not start.
- **`NODE_ENV=test` silences the logger** (§9.1 logging). Vitest sets it, spawned children inherit
  it, so any assertion reading a worker's log saw nothing. The harness spawns with
  `NODE_ENV=development`.
- **Log output lags the database.** The pretty-print transport is a separate thread, so a count
  read the instant a row changes can be short. Log assertions must be waited for — and where the
  database already proves the claim, the log assertion was removed instead: `attempts = 3` *is*
  the evidence of three deliveries.
- **RSS measures garbage, not what a process holds.** A13 was first written against peak RSS, as
  §14 had it, and failed its band: two runs of the same streaming import read +82 and +45 MB,
  because V8 collects lazily and lets more garbage pile up over a longer run. What was still alive
  after each full collection was flat. A13 now forces a collection before every reading, through a
  probe the harness loads into the worker, so nothing in `src/` measures itself — and warms the
  worker up at full size first, since its live memory climbs over the first several thousand rows
  it ever processes before levelling off.

**Coverage carries no threshold, by design.** The reliability paths execute in child processes
where V8 coverage cannot observe them, so a percentage gate could only be satisfied by unit tests
that mock Prisma and BullMQ — and every bug these paths actually had (the stale `succeed()`
predicate, the silent `queue.remove()`, the stall black hole) needs two real processes and a real
database to reproduce. The gate for reliability is the named assertions of §14; coverage is
reported for information.

**The suite's teeth were verified, not assumed.** Re-scoping the ledger key to the attempt number —
`${job.id}:charge:${job.attempts}`, the plausible "fix" for a key thought to be colliding — makes
A3 fail with 12 ledger rows for 6 jobs. A4 still passes, correctly: it redelivers an already
terminal job, so `claim()` refuses and the handler never runs. The two gate different layers.

**Node version:** `engines` declares `>=24 <25` and CI runs 24, but local development is on 26.
Only logging reads `NODE_ENV` and nothing reads the Node version, so this is latent rather than
broken — but CI is the stricter of the two and the field should be widened or the local runtime
aligned.

### 15.2 Phase 8 — written 2026-11-12

Built in this order, each step with its tests: the HTTP edge (8.0, 8.5); metrics from both
processes (8.1, 8.2); `trust proxy`, then rate limits and per-account caps (8.4, 8.3 — D16, D32);
dead-letter inspection (8.6); the correlation id across both processes' logs (8.7); the sweep of
replaced image folders (8.8). Each section below is written when its step lands.

Two dependencies were re-verified at the start of the phase:

- `@nestjs/throttler` 6.7.1 declares Nest 12 as a peer.
- `prom-client` was deprecated in August 2026 for `@prometheus-io/client` — the same library,
  adopted by the Prometheus project. Phase 8 uses the new name.

#### The HTTP edge — 8.0, 8.5

One function, `configureApp()`, sets the edge up — in `main.ts` and in every in-process test
that boots `AppModule`, so those tests run against the edge that ships. In the order a request
meets it:

| Step | Why there |
|---|---|
| Request id | The body parser rejects a request before Nest's module middleware — pino-http among them — ever runs. Without an id assigned first, every `400` and `413` from the parser answered with `requestId: "undefined"` |
| helmet | Security headers on every response, and no `X-Powered-By: Express` |
| CORS (`CORS_ORIGINS`) | Before the parser: a browser reads an error only from a response that carries its CORS headers, so a `413` would otherwise reach a dashboard as an opaque network failure |
| JSON body parser, 60 000 bytes | Twice the largest body a route takes: an `image.process` batch of 50 SKUs of 100 characters, each sent as a six-byte `\u` escape, is 30 000 bytes. Worked out in code from `IMAGE_BATCH_MAX` and `SKU_MAX_LENGTH`, so raising either raises it, and a test sends that batch. JSON only: no route reads a form |

- **An empty `CORS_ORIGINS` admits no browser origin.** A request without an `Origin` — a
  script, `curl`, the harness — is not affected: CORS is enforced by browsers, not by the server.
- **The socket uses the same list,** through an `IoAdapter` subclass. A gateway's decorator is
  evaluated when its file is imported, before any configuration exists, so `origin: true` there
  could not have been replaced by configuration. The `cors` option binds only a browser's polling
  requests; a WebSocket upgrade is not subject to CORS. That is accepted rather than patched with
  an `allowRequest` origin check: a socket authenticates with a bearer token in its handshake,
  not an ambient cookie, so a foreign page has nothing to ride on.
- **A body the parser refuses keeps its status.** The parser's errors are `http-errors` objects,
  and Nest converts only invalid JSON (a `SyntaxError`) into an `HttpException`. The exception
  filter passed the rest through as an internal error: every body over the limit answered `500`
  and was logged as an unhandled exception. It now maps any error marked `expose: true` to its
  own status — `413 PAYLOAD_TOO_LARGE`, `415`.

#### Metrics from both processes — 8.1, 8.2

What is exported is listed in §12.3. How:

- **A port of their own, off unless set.** Not a route on the API: the edge's CORS and the rate
  limits of 8.3 would apply to Prometheus, and a firewall could not close metrics while leaving
  the API open. The worker has no other HTTP server anyway. Off by default because a port that
  answers anyone is opened only where a deployment asks for it — and because the API and a
  worker read one `.env` locally, where a shared default would have the second fail to bind.
  The port opens from `main.ts` and `worker.ts`, not on bootstrap, so a test that compiles a
  module binds nothing.
- **A port that cannot be bound stops the process at startup,** like any misconfiguration, rather
  than leaving it running unscraped.
- **The backlog gauges come from the API alone.** They describe the whole system — Postgres and
  Redis read the same from anywhere — so every worker exporting them would make a sum count the
  backlog once per worker. They are read at scrape time, not kept up to date by the code that
  changes them: a count kept in memory drifts from the database the moment a process dies
  between a write and its increment.
- **A source that cannot be read drops its series from that scrape.** One failing `collect()`
  fails the registry's whole answer, so each is caught: with Redis down, the queue states vanish
  while the outbox, the dead letters and the process's own metrics still arrive. Dropped, not
  zeroed and not left stale: a gap on a graph reads "unknown", a zero reads "empty".
- **One histogram, not a histogram and a counter.** A histogram's `_count` per label set is a
  counter, so the attempts by outcome — the failure rate's numerator and denominator — come with
  the durations.
- **`(type) WHERE status = 'DEAD_LETTERED'`,** a partial index (§4.3), because the dead-letter
  count runs every scrape across all accounts. The count is raw SQL with the status written in:
  Prisma sends the status as `CAST($1::text AS "JobStatus")`, worked out only when the query
  runs, so the planner cannot match it to the index's `WHERE` and read every job instead. An
  integration test checks the plan names the index. *Corrected 2026-11-18: this bullet had said
  `EXPLAIN` showed Prisma's own query using the index; it never did.*
- **BullMQ's own `exportPrometheusMetrics()` was not used:** it returns text of its own, outside
  the registry, without the `role` label or the outbox stage before the queue.
- **Request metrics came with the rate limits** (below), where `429`s by route are the number
  worth having.

#### The client's address and rate limits — 8.4, 8.3

The first half of 8.3. Per-account caps on S3 work (D32) are its second.

Every route has a baseline; the ones where one request costs real work set a stricter limit.
Limits are per route: a caller refused on one still reaches the others.

| Route | Counted per | Limit | Why |
|---|---|---|---|
| Any other route | account, or address before sign-in | 300 a minute | Five a second, where a dashboard polling every couple of seconds uses one. Reads are indexed and pages hold at most 100 |
| `POST /auth/login` | address | 10 a minute | Each guess costs an Argon2 hash |
| `POST /auth/register` | address | 5 an hour | Each account brings limits of its own, so this bounds how many fresh sets one address mints |
| `POST /auth/refresh` | address | 60 a minute | The database work of one address replaying stale tokens |
| `POST /auth/password` | account | 10 an hour | Each attempt costs an Argon2 verify. A stolen access token lives 15 minutes; this bounds its guesses at the password it would need to lock the owner out |
| `POST /jobs` | account | 60 a minute | Each accepted job is worker time; many images go in one `image.process` batch |
| `POST /jobs/:id/retry` | account | 60 a minute | A re-drive runs a job again, as a submit does — and a job that always fails could otherwise be re-driven without end |
| `POST /jobs/retry` | account | 10 a minute | Each call re-drives up to 1000 dead letters |
| `POST /uploads` | account | 10 a minute | Each slip lets its holder store up to 50 MB |
| `POST /pipelines` | account | 60 a minute | As a submit: one more is one more import, and the import's cap and one running pipeline bound the work |
| `POST /api-keys` | account | 10 an hour | An account holds one switched-on key on Free, five on Pro; this bounds how often they can be replaced |
| `POST /admin/api-keys/revoke` | account | 10 a minute | One call can revoke every key there is |
| `POST /billing/checkout`, `POST /billing/portal` | account | 20 an hour | Each call can make a session at Stripe; a person clicks a few |
| `POST /billing/webhook` | — | none | Only Stripe calls it, signed; a `429` would only make Stripe send it again |

- **Over the limit: `429 TOO_MANY_REQUESTS`, with `Retry-After` in seconds** — exposed through
  CORS, since a dashboard has to read it to know when to try again. The request that goes over,
  and every one for a window after it, is refused. Every request counts, a replay (D16) and one
  then refused by validation alike: the limiter runs before the pipes.
- **Global, like the JWT guard.** A route added later is limited by the baseline without anyone
  remembering to; `@RateLimit()` only makes a route stricter.
- **Per account once signed in, per address before.** The limiter is registered after
  `JwtAuthGuard`, in `AppModule` beside it — global guards run in the order they are registered —
  so it knows the account: a new address does not reset an account's count, and an office behind
  one address does not share one. A flood of requests with no valid token is refused by the JWT
  guard before it is counted, at the cost of one signature check each.
- **The address is the connection's unless `TRUST_PROXY` names the proxy.** Behind Caddy
  (phase 11) every connection comes from the proxy, and every client would share one limit. But
  trusting `X-Forwarded-For` from anything other than the proxy lets a client write its own
  address — a fresh limit on every request — so it is off unless set, and `true`, which trusts
  every hop, is refused at startup. The proxy's addresses are safer than a hop count, which also
  believes a client that reaches the API around the proxy.
- **Counters live in the API's memory.** Exact while one API instance runs, which phase 11 does;
  a restart resets them. A second instance is the trigger to move them to Redis — and since
  `@nest-lab/throttler-storage-redis` does not declare Nest 12, to a storage of our own.
- **A flood shield at the proxy is left to phase 11.** The proxy sees addresses, not accounts, so
  it can only cap requests per address across every route — coarser than this, and refused before
  Node spends anything. Caddy needs a plugin for it, built in with `xcaddy`; nginx has `limit_req`.
- **`RATE_LIMITS=false` in the test tiers only.** Every test file registers its accounts from one
  address, far past the registration limit; the integration tests of the limits switch them on.
- **Request metrics** (§12.3) are timed from the first middleware, so a body the parser refuses
  is counted too. A request no controller took is `unmatched`: Nest mounts module middleware —
  the logger — as a wildcard route, `{/*splat}`, so `req.route` is not empty for it, and no
  controller's route has a wildcard.

#### Per-account caps — 8.3 (D32)

The second half of 8.3. A rate limit bounds how often an account asks; a cap bounds how much it
holds at once.

| What | Cap per account | Over it | Why |
|---|---|---|---|
| `import.csv` queued or running | 3 | `429 TOO_MANY_UNFINISHED_JOBS` | Each holds one download of up to 50 MB, and a store imports one catalog at a time |
| `image.process` queued or running | 50 batches | `429 TOO_MANY_UNFINISHED_JOBS` | 2 500 products in flight; a larger catalog sends its next batch as one finishes |
| `ai.enrich` queued or running | 10 batches | `429 TOO_MANY_UNFINISHED_JOBS` | The AI queue runs 20 a minute for every account together, first come first served: ten is half a minute of it, so one account's backlog never holds the others' back for longer |
| Pipelines running | 1 | `429 TOO_MANY_RUNNING_PIPELINES` | Its batches count against no cap while they hold their place, so the run as a whole is limited |
| Products | 500 on Free, 5 000 on Pro (BILLING_SPEC B2) | The import reports the row as invalid, with why | What `products/`, which never expires, holds images of — about 6 GB at worst — and what a pipeline makes batches from: at most 250 AI batches, about twelve minutes of the AI queue |
| Upload slips | 20 in any 24 hours | `429 TOO_MANY_UPLOADS` | Room many times over for a store re-uploading after a mistake. With the 7-day lifecycle, one account holds at most about 8 GB |

- **`MOCK` and `CHARGE` have no cap:** they use neither the bucket nor the model, and the submit
  rate bounds them.
- **A pipeline's batch holding its place is not counted** (§6.3e): the pipeline is capped as a
  whole. Re-driven after its first finish, it counts.
- **Every way back to work is capped:** a submit, a re-drive, and a bulk re-drive — without the
  last, one call would bring a thousand dead imports back at once. A bulk re-drive brings back a
  capped type only as far as there is room, and the rest stay dead-lettered, in `remaining`. A
  type already at its cap is left out of the query, not only out of the batch: older dead imports
  would otherwise fill every batch, and the dead letters behind them would never be reached.
- **`429`, without `Retry-After`.** As with a rate limit, nothing is wrong with the request and
  the same one succeeds later — but when depends on the account's own jobs, which `job.updated`
  reports.
- **A replay is still a replay** (D1). The job is written before the cap is checked, so a replay
  fails first, on its unique key, and is answered with the job it already has.
- **Counting and writing are one step, under a lock per account:** `pg_advisory_xact_lock`, keyed
  by the account and held until the transaction ends. Two requests that each counted one free
  place would otherwise both take it. Other accounts never wait on it, and a `MOCK` or `CHARGE`
  submit never takes it. Fired together over HTTP, two requests never overlap — each transaction
  lasts a couple of milliseconds — so the tests hold the lock themselves with the last place
  filled, and check that the request under test waits and then refuses.
- **A slip is a row** (§4.8): counting needs a record, and there was none. Counting the files
  under the account's prefix in S3 instead would cost an S3 call per slip, miss slips not yet
  used, and need gigabytes of real uploads to test.
- **The `uploads/` lifecycle stays 7 days.** A day would cut what one account can hold from about
  8 GB to about 2 GB, but a dead import more than a day old could no longer be re-driven — its
  file gone, the seller would have to upload it again. One account's worst case costs cents a
  month either way; many accounts at once is what the budget alarm is for (§13.4).
- **What the caps do not bound: downloads over a day.** Three imports at a time, each reading one
  50 MB file, can follow one another for as long as the account keeps submitting or re-driving
  them. From the phase-11 VPS, outside AWS, S3 bills that transfer, at about $0.09 a GB. The
  budget alarm is the backstop; a daily allowance of import attempts per account is the next step
  if it ever fires.

#### Logs joined by correlationId — 8.7

The request id is the job's `correlationId` (§6.1), and every line about the job carries it as a
field, in both processes. One search returns the request that queued a job and every attempt the
worker made of it (A28).

| Line | Fields |
|---|---|
| Any line the API writes while it handles a request | `correlationId` |
| The line that closes a request | `correlationId`, the whole `req` and `res`, `userId`, and `apiKeyId` when an API key made it — the key's id, never the key; `Authorization` is redacted |
| Any line the worker writes while it runs a job: the processor's, the handler's, anything they call | `correlationId`, `jobId`; `jobType` and `attempt` once the attempt has claimed the job |
| A job that stalled, or that the queue abandoned and the `failed` event or the sweep finished | `correlationId`, `jobId` |

- **A stall is read back from the queue.** BullMQ's `stalled` event names only the queue entry,
  so the worker reads the entry for the ids — one Redis read, on a rare event. It is the line a
  search for a lost run most needs.
- **A context, not a logger passed along.** The worker opens a log context for each run with
  nestjs-pino's `runInContext`, the counterpart of what pino-http does for each request, and any
  `Logger` used inside it writes the fields, however deep. A logger passed by hand reaches only the
  code it is passed to; a handler's lines and a transition's would fall outside.
- **One name in both processes.** pino-http calls the request id `reqId` and binds the whole
  request to every line. The API binds only the id, as `correlationId`, and leaves the request to
  the line that closes it.
- **A re-drive is a request of its own.** The runs it starts are logged under its id, not the
  submit's, and so is the sweep's line for a delivery a re-drive queued: an id answers "what did
  this request cause", and `jobId` joins a job's lives. `Job.correlationId` stays the submit's.
- **A story ends in a line.** A succeeded attempt logs that it succeeded; a search used to end at
  "Running job".
- **The id is the client's when it sends one** (`X-Request-Id`), so it can be quoted back. A job
  that failed for an internal reason shows its owner the id the worker logged the reason under
  (§7.7). Only one shaped like an id is kept — up to 128 letters, digits and `_.:-` — since it is
  logged, stored on every job the request submits and shown to their owner; any other gets one of
  ours, which the response's header carries.
- `status` had been listed as a standard field and is not one: it changes during an attempt, so
  a field bound when the attempt starts would be wrong by its end, and each line says what
  happened.

#### Replaced image folders — 8.8

A product's image lives in a folder named by the hash of the URL it was made from (§6.3c), so an
import that changes the URL leaves the old folder behind, and `products/` never expires (§13.4).
`ImageFolderSweeper` lists `products/` every 6 hours and deletes a folder when both hold:

| Kept while | Why |
|---|---|
| it is the folder of the URL the image was made from (`imageSourceUrl`) | the row points at it: the seller's image |
| it is the folder of the product's current URL (`imageUrl`), made or not | a job may be making it now — a URL switched back to an old one rewrites that old folder |
| anything in it was written within the last day | a re-render rewrites every file, so a day of quiet says no job is using it |

- **The rows are read after the listing,** so a URL changed while the listing ran is seen. What is
  left open: a URL switched back after that read, whose job then downloads, renders and writes the
  folder before the delete is sent — a whole job inside one S3 request. Closing it would take a
  folder per render recorded on the row, or a versioned bucket; neither is worth it for that.
- **A folder whose product no longer exists is deleted,** so an account's images go some time after
  the account does.
- **A folder is judged whole.** A listing page can end partway through one, so it is held until a
  key of the next folder shows it complete; otherwise an old file could go while a newer one in
  the same folder is still being written.
- **Keys of any other shape are left alone:** only what the image handler writes is the sweep's to
  judge.
- **Every worker sweeps.** Deletes are idempotent, and the cost is one listing of the bucket per
  worker per run, at $0.005 a thousand keys. No lock was added for it.
- **The first sweep comes 6 hours after the worker starts,** so a worker restarted more often than
  that never sweeps, and old folders wait for one that stays up. Sweeping at start would be worse:
  CI starts workers on an empty database against the real bucket, and would judge every folder in
  it unused. Storage is all a late sweep costs.
- **S3 answers a bulk delete with 200 and lists what it refused,** so the refusals are checked and
  thrown; read as success, the sweep would count as deleted folders that are still there.
- **The integration test sweeps one account's prefix only.** The bucket is shared with every other
  run; a sweep of all of `products/` from a test would judge their images by its own database's
  rows.
- The IAM policy already allows `s3:ListBucket` and `s3:DeleteObject` (§13.4).

### 15.3 Phase 10 — written 2026-11-26

Load testing asks two things. Does the invariant — every accepted job ends once, and its side
effect with it — hold when the system is contended? And where is the ceiling? The second is a
number only against a named machine and targets named beforehand, so both are fixed here, before
any run.

#### The box

A laptop's twelve cores say nothing about a server. The API, two workers and Redis run as
containers pinned to the same two cores, with 4 GB between them: the smallest VPS phase 11 will
buy, which must therefore have at least that. Postgres runs on four other cores, standing in for
the managed database, and k6 on cores of its own, so the load does not spend the box's CPU making
itself. The image is phase 11's Dockerfile (11.1), built here instead, so what is measured is what
ships. The box stands in for the target host in D10 too; phase 11 runs A18 once on the real one.

What it does not reproduce: a managed Postgres is a network hop away, a millisecond or two a query
rather than a tenth, and Docker Desktop runs Linux in a VM. Measured latency is a floor, and is
reported as one.

#### The load

- **Accounts:** 100, each seeded with a write API key before the run, since sign-up allows 5 an
  hour from one address. Each submits at most once every two seconds, under `POST /jobs`' 60 a
  minute: the rate limits stay on, because their Redis round trip is part of every submit.
- **Jobs:** `MOCK` of 100 ms in 2 steps (80 %) and `CHARGE` with a 50 ms delay (20 %), each with
  its own `Idempotency-Key`. Both are uncapped, and the test sets how long they run, so what is
  measured is the engine — claim, outbox, queue, progress, finish — not a handler. `CHARGE` writes
  the side effect A3 counts.
- **Capacity, by arithmetic:** two workers at `WORKER_CONCURRENCY` 5 run 10 jobs at once, about
  110 a second at 90 ms each before the engine's own time. The sustained rate is half that.

#### Scenarios

| Scenario | Shape | Answers |
|---|---|---|
| **Sustained** | 50 submits a second for 10 minutes: 30 000 jobs | Whether latency holds and the workers keep up |
| **Burst** | 2 000 submits, unpaced, from 100 virtual users | How fast the API accepts, and how the queue absorbs and drains |
| **Kill (A9)** | Sustained, one of the two workers `SIGKILL`ed at minute 5 and restarted 30 s later | Whether A2 and A3 hold under load |
| **Starvation (D6a)** | 100 `MOCK` jobs of 10 s at once, then `CHARGE` at 5 a second for 60 s | Whether a slow job type holds a fast one back in the shared queue |

#### Targets — fixed 2026-11-26, before any run

| What | Scenario | Target |
|---|---|---|
| Submit latency | Sustained | p95 ≤ 100 ms, p99 ≤ 250 ms |
| Submit latency | Burst | p95 ≤ 500 ms |
| Failed submits | Every one | None: a 5xx, a timeout or a refused connection fails the run |
| Keeping up | Sustained | Jobs finished each minute within 5 % of jobs submitted |
| Queue depth | Sustained | ≤ 200 waiting at every sample: four seconds of input |
| Drain | Sustained, burst, kill | Every job terminal ≤ 60 s after the last submit |
| A2 | Every one | Terminal jobs = accepted submits; none `QUEUED` or `RUNNING` after the drain |
| A3 | Kill | `SideEffect` rows = `CHARGE` jobs: none missing, none twice |
| Run once | Every one | Every job finished on its first attempt, but those the killed worker held |
| D6a | Starvation | `CHARGE`'s wait, `startedAt − createdAt`, p95 ≤ 5 s; over it, the queue is split |
| D10 | A18, on the box | No stalled job, and the worker's event loop never late by more than 1 s |

A target missed is reported with its measurement and what meeting it would take, not moved
(§15's exit criterion).

#### What a run records

k6's latency percentiles and failed requests; `relay_queue_depth` and every process's
`relay_db_pool_*` from `/metrics`, every 5 s; from `Job`, each job's wait and run time and when the last one finished; the `SideEffect` count;
and each container's CPU and memory from `docker stats`. Each run's numbers are kept in the repo
with the commit they ran against: `load/run.sh` writes it into the run's folder, noting uncommitted
changes, and the runs a result rests on are copied to `load/reports/`.

"Waiting" is `relay-jobs`' committed jobs not yet running: those still in the outbox and those
`waiting`, `prioritized` or `delayed` in the queue. k6 checks the targets it can see — latency,
failed submits, the depth, and that it kept the rate — and fails the run on a miss. The rest are
in the database, so the collector waits until no job is `QUEUED` or `RUNNING` and checks them
there: A2 against k6's count of accepted submits, A3, jobs run once, the drain, keeping up over
each whole minute, `CHARGE`'s wait. A run that misses either kind exits non-zero.

#### The files

- **`Dockerfile`**: one image, started as the API or the worker. Its `migrate` target carries the
  Prisma CLI and runs before either process starts, as the release step; `runtime` runs as the
  `node` user and has no `.env` in it. _Built in 10.2a._
- **`load/compose.yml`**: the box, a Docker project of its own with its own database and Redis, so
  a run leaves the development data alone and `down -v` throws it away. `MOCK` and `CHARGE` use
  neither S3 nor a model, so the processes get a bucket name and placeholder credentials, which
  they resolve at boot without calling S3, and the fake model.
- **`load/seed.mjs`**: the 100 accounts, written straight into the database with keys minted by
  the app's own build, since sign-up allows 5 an hour from one address. The keys go to
  `load/results/`, which git ignores.
- **`load/k6/`**: `sustained.js` (also the kill scenario's load), `burst.js`, `starvation.js`, and
  `lib.js` with the submit, the job mix and the sample of the depth and the pools. Each run's
  idempotency keys start with its own id. _Built in 10.2b._
- **`load/run.sh <scenario>`**: a fresh box (`down -v`, up, seed), `docker stats` every 5 s, the
  scenario, then the collector; for `kill`, worker-1 is `SIGKILL`ed at 5 minutes and started again
  30 s later with `docker start`, which, unlike compose, does not run the migrations again.
  Seeds two accounts for every submit a second, at least 100. Results go to
  `load/results/<time>-<scenario>/`, with the commit and the run's settings.
- **`load/collect.mjs`**: the database's targets, and each container's CPU and memory, into
  `summary.json`.
- **`load/reports/<run>/`**: the runs the results below rest on, kept in the repo: k6's summary,
  the collector's `summary.json`, `docker stats`, and the commit.
- **`load/ceiling.sh <rate>…`**: the sustained scenario at each rate in turn, two minutes each, until
  one misses a target (_The ceiling_, below). `WORKER_CONCURRENCY` and `DATABASE_POOL_MAX` set the
  box's. _Built in 10.5a._

#### Results — 2026-11-30, at `15e94bf`

The four scenarios at full size, one after another on the box.

| What | Scenario | Target | Measured | |
|---|---|---|---|---|
| Submit latency | Sustained | p95 ≤ 100 ms, p99 ≤ 250 ms | p95 4.9 ms, p99 7.7 ms | met |
| Submit latency | Burst | p95 ≤ 500 ms | p95 200 ms, p99 538 ms | met |
| Failed submits | Every one | None | None of 62 402 | met |
| Keeping up | Sustained | Each minute within 5 % | 9 of 9, the widest 4 jobs in 3 000 | met |
| Queue depth | Sustained | ≤ 200 waiting | 0 at every sample | met |
| Drain | Sustained, burst, kill | ≤ 60 s | 0.1 s, 16.7 s, 0.1 s | met |
| A2 | Every one | Terminal = accepted | 30 001, 2 000, 30 001 and 400, all terminal | met |
| A3 | Kill | One `SideEffect` per `CHARGE` | 6 000 for 6 000 | met |
| Run once | Every one | First attempt, but the killed worker's | None retried; in kill 3, of the 5 allowed | met |
| D6a | Starvation | `CHARGE` waits p95 ≤ 5 s | p95 92.9 s, worst 95.8 s | **missed**; not split (D6a) |
| D10 | A18, on the box | No stall, event loop ≤ 1 s late | Three runs: no stall or retry; event loop at most 48 ms late, Redis 18 ms | met |

- **Sustained:** at 50 a second the box is mostly idle. The API averaged 17 % of a core, each
  worker 7 %, Redis 4 %: about a sixth of the two cores. The latency is a floor (_The box_).
- **Burst** reaches the ceilings the sustained rate does not. The API took the 2 000 submits in
  under 3 s, some 700 a second, at up to 1.2 cores. The workers ran them at about 100 a second,
  2 000 jobs from the first submit to the last finish in some 19 s, while their CPU stayed under a
  third of a core: the 10 slots of `WORKER_CONCURRENCY` at about 100 ms a job, as the arithmetic
  said. Their ceiling is their slots, not their CPU.
- **Kill (A9):** worker-1 `SIGKILL`ed at minute 5 and started 30 s later. 3 jobs needed a second
  attempt; none was lost, and each of the 6 000 charges wrote its side effect once. Submit latency
  held: p99 8.8 ms, the slowest single submit 302 ms.
- **Two workers (10.4):** across 62 402 jobs, none was claimed twice. Every claim counts an
  attempt, and outside the kill every job finished on its first; only a release hands one back,
  on a graceful stop or a busy service, and these runs have neither.
- **Starvation (D6a):** the 100 slow jobs filled the 10 slots for some 100 s, and the charges
  waited behind them in the one queue. D6a's trigger is met; the queue is not split (D6a, §8.1).
- **Not yet found:** the ceiling under sustained load. 50 a second is half the arithmetic's
  capacity, and the box carried it with room to spare; 10.5 raises the rate until a target breaks.

#### The ceiling (10.5) — written 2026-12-01, before its runs

The ceiling is the highest rate at which every sustained target holds — latency, failed submits,
depth, the rate kept, keeping up, the drain, A2, A3, run once — for two minutes on a fresh box.
`load/ceiling.sh` tries rising rates and stops at the first miss. Every rate gets two accounts per
submit a second, so the rate limits never bind.

| Sweep | The box | Rates | Expected, by arithmetic |
|---|---|---|---|
| As built | `WORKER_CONCURRENCY` 5, pools of 10 | 50, 75, 100, 125 | About 100 a second: 10 slots at some 100 ms a job. Depth and keeping up break first, not latency |
| More slots | `WORKER_CONCURRENCY` 20 | 100, 150, 200, 250, 300, 400 | Up to some 400 by the slots. What binds before that is what the sweep is for: the two cores, a worker's 20 jobs sharing its 10 connections, or Postgres |

Each run also records every process's pool: connections busy and queries waiting, every 5 s. A
sample is an instant, so a pool that waits only between two of them is missed; one that binds
waits at most of them. If a pool waits at the ceiling, the same rate again with
`DATABASE_POOL_MAX` raised shows whether it was the limit.

**Backpressure.** Relay refuses no work for being busy: a submit is accepted once Postgres has it,
and the queue absorbs what the workers cannot run yet. The run that misses is kept like the
others, because it shows where the excess goes: into the queue, the outbox, or the submit's own
latency. A2, A3 and run once must hold in it too — overload may delay work, never lose it or repeat
it. Whether Relay should refuse work past some depth is decided from what it shows.

#### The ceiling — results, 2026-12-01, at `a619145`

Two minutes a rate on a fresh box, every run in `load/reports/`. The second sweep's runs from its
rerun at 200 a second on had k6 ready a second's worth of virtual users rather than 50 (below):
they record `a619145` with that change to the load generator uncommitted, and nothing else.

| Rate | Slots | Submit p95 / p99 | Waiting, max | API CPU, mean / peak | Postgres CPU, mean | |
|---|---|---|---|---|---|---|
| 50, 75, 100 | 10 | ≤ 5.6 / 10.2 ms | 0 | ≤ 24 / 37 % | ≤ 22 % | met |
| 125 | 10 | 4.9 / 12 ms | 2 377 | 26 / 34 % | 24 % | **missed:** depth, keeping up |
| 100, 150 | 40 | ≤ 5.1 / 15.8 ms | 0 | ≤ 31 / 40 % | ≤ 29 % | met |
| 200, first | 40 | 5.4 / 20 ms | 0 | 37 / 48 % | 37 % | **missed:** 3 submits k6 dropped |
| 200 | 40 | 5.5 / 22 ms | 0 | 38 / 50 % | 41 % | met |
| 250 | 40 | 8.9 / 43 ms | 1 | 47 / 74 % | 49 % | met |
| 300 | 40 | 25 / 196 ms | 8 | 60 / 74 % | 67 % | met |
| 350 | 40 | 40 / 418 ms | 30 | 65 / 91 % | 69 % | **missed:** p99 |
| 350, pools of 20 | 40 | 38 / 275 ms | 5 | 66 / 99 % | 73 % | **missed:** p99 |

- **As built: 100 a second.** The workers' 10 slots are the limit. At 125 they finished some 105 a
  second, the queue grew to 2 377 and jobs waited up to 23 s, while submits stayed at 5 ms and
  every other gauge idled: each worker at 13 % of a core, its pool at most 3 of 10 busy, none
  waiting. A setting, not the machine.
- **With 20 slots a worker: 300 a second.** The workers are not the limit: at 350 jobs started
  within 0.04 s, their pools were at most half busy, each worker used a third of a core. The API
  is. One Node process runs its JavaScript on one core; at 350 it averaged 65 % of it and peaked
  at 91 %, and while the median submit stayed at 3 ms the slowest hundredth waited behind the busy
  loop. Its pool filled when it stalled — 70 queries waited in one sample at 300 — and doubling
  the pools to 20 at 350 eased the tail, 418 to 275 ms, without meeting the target, the API then
  peaking at 99 %: the pool shows the stall rather than causing it. Postgres used at most one of
  its four cores throughout.
- **The first run at 200** missed on k6, not the box: 3 of 24 001 submits not started on time,
  every target on the box met. k6 had 50 virtual users ready and needed 54 during one 321 ms
  response, and a user added mid-run is not ready in time. `sustained.js` now readies one per
  submit a second; the rerun met everything.
- **The box at 300:** the API 60 % of a core, each worker 34 %, Redis 12 % — 140 % of its 200 %.
- **What it means.** `WORKER_CONCURRENCY` stays 5: D10 holds it there for image work, whose
  renders share these cores, and 10.6 re-measures that on the box. Light jobs on a queue of their
  own could run 20 a worker and carry some 300 a second, if D6a's split is ever made. Past that the
  API is the ceiling: more API processes, which need more cores and D13's socket adapter, or less
  work in each submit.

**Where the excess goes.** With the workers the limit (125 a second, 10 slots), into the queue:
submits stayed at 5 ms and none failed, jobs waited up to 23 s, and the backlog drained 23 s after
the last submit. Redis grew by about 2 MB for its 2 377 waiting jobs. With the API the limit (350),
into the submit's own answer: p99 418 ms, the slowest 1 s, the queue under 30. A2, A3 and run once
held in every run, 270 006 jobs, and no submit failed. Relay keeps accepting past its ceiling; D34
defers refusing work until a backlog could matter.

### 15.4 Phase 11 — written 2026-12-04

One server runs Relay, sized for a portfolio demo at the lowest price that holds it. It is idle
most of the time and makes no promise of uptime.

#### The host

- **AWS EC2 `t4g.small` in `eu-central-1`.** Two Graviton vCPUs and 2 GB. Free under AWS's T4g
  trial until 2026-12-31. After that, about $14 a month, plus $3.65 for its public IPv4 address
  and about $2 for a 20 GB gp3 disk. It sits in the bucket's region, so its S3 traffic costs
  nothing.
- **ARM, like the Macs the image is built on.** The image M10 measured runs on it unchanged.
- **Smaller than M10's box, and burstable.** It has 2 GB where the box had 4, and its CPU
  averages 20% of its two cores before it spends credits. §15.3's ceiling describes the box, not
  this host. 11.10 runs A18 on it once.
- **`t4g.micro` (1 GB) refused.** The five services take about 400 MB idle, measured below; a
  worker reaches 1 GB in A18's image batches; and the system and Docker need about 300 MB.
- **The name is a free DuckDNS subdomain; no domain is bought.** Let's Encrypt's HTTP-01 challenge
  needs only port 80 open and the name pointing at the server. An Elastic IP keeps that address
  through a stop, at the same $3.65.

#### Postgres on the server — D35

§15's row for phase 11 assumed a managed database. Neon's free plan, the managed option at $0,
gives 100 CU-hours a month: about 400 hours at its smallest size, counted while the database is
awake. It sleeps only after 5 idle minutes, and the outbox relay reads it every second (§4.5), so
it never sleeps; the hours would run out around day 17 of each month. Supabase's free plan keeps
no backup we can restore and allows two projects. RDS costs about $15 a month once credits end.

So Postgres runs in compose beside the API: it costs $0 and uses about 30 MB idle. What a managed
database would have owned is now ours: backups and a rehearsed restore (11.7), a nightly
`pg_dump` to S3. If the server's disk is lost, so is everything written since the last dump.

#### The layout — `deploy/`

| Service | What it is | Published |
|---|---|---|
| `caddy` | HTTPS for the domain; `reverse_proxy` to the API, WebSockets included | 80, 443 |
| `api` | `node dist/main.js`; healthy once `/health` answers | — |
| `worker` | `node dist/worker.js` | — |
| `postgres` | 17.11, as development and CI run | — |
| `redis` | 7.4.11; `maxmemory` 200 MB under its 256 MB cap, `noeviction` | — |
| `migrate` | `prisma migrate deploy`, once per `up`, before `api` and `worker` (11.5) | — |

- **Only Caddy can be reached from outside.** `/metrics` is not served, since `METRICS_PORT` is
  unset. The firewall opens 22 to one address, plus 80 and 443 (11.2).
- **`TRUST_PROXY=uniquelocal`.** Every connection to the API comes from Caddy's private address
  on the compose network; the API publishes no port, so nothing else can reach it. Caddy writes
  `X-Forwarded-For` itself and drops what a client sent.
- **S3 is opened by the instance's IAM role; no access key is kept on the server.** The SDK reads
  an empty key as none and asks the instance metadata service. From inside a container that is
  one hop further, so the instance's metadata hop limit must be 2 (11.2).
- **Each secret goes, by name, only to the process that uses it,** from `deploy/.env`. The worker
  gets no JWT secret (§11). A missing secret stops compose before anything starts.
- **Every long-running service is `unless-stopped`.** Docker starts at boot, so a reboot brings
  them back unattended.
- **Each service has a memory cap,** so a runaway process is killed and restarted on its own
  rather than wherever the kernel chooses. The host adds swap for a peak that meets the rest.
- **Logs rotate at 3 × 10 MB per service.** Docker keeps every line forever by default, which
  would fill the disk.
- **The images are built on the server from its checkout** (`up --build`). No registry, nothing
  to pay for or to log in to. The build costs a few minutes of CPU credit, beside the running
  app.

#### Rehearsed — 2026-12-04, on the laptop

`deploy/rehearsal.env` runs the same compose file with `localhost` and placeholder secrets:

- **Startup:** all six services came up healthy and the migrations applied.
- **HTTPS:** `/health` and `/ready` answered over HTTPS, signed by Caddy's own authority. HTTP
  answered `308` to HTTPS, and `/metrics` answered `404`.
- **A job end to end:** register, log in, a `MOCK` job, then `SUCCEEDED`, through Caddy, the API,
  Redis and the worker.
- **socket.io through Caddy:** the polling handshake answered `200` and the WebSocket upgrade
  `101`.
- **The client's address:**
  - 11 logins from the laptop, each with a different forged `X-Forwarded-For`: the limit refused
    the 10th as it would without the header.
  - Meanwhile a second client's login was answered `401`, within its own limit.
  - So the API sees each client, and a forged header buys nothing.
- **Restarts:** the worker's process exited and Docker started it again. `docker kill` is a manual
  stop and is left stopped, as `unless-stopped` intends.
- **Memory idle:** API 200 MB, worker 143 MB, Postgres 31 MB, Caddy 19 MB, Redis 11 MB. That is
  about 400 MB of the 2 GB.

A laptop cannot rehearse a reboot, Let's Encrypt or the IAM role; they are checked on the server.

#### Deployed — 2026-12-04

`https://relay-jobs.duckdns.org`, at `04e8e1c`, on a `t4g.small` with a 14 GB disk.

- **The server:** Ubuntu 24.04 on ARM, with Docker from Docker's own repository, 2 GB of swap,
  and `ufw` allowing 22, 80 and 443. Only token-based metadata access (IMDSv2) is allowed.
  - `ufw` does not guard the ports Docker publishes: Docker writes its own firewall rules ahead
    of `ufw`'s. For those, the security group is the boundary that holds. Only 80 and 443 are
    published.
- **The first build and start took 3 min 12 s** on the server.
- **HTTPS** carries a Let's Encrypt certificate, which Caddy renews; HTTP answers `308`.
- **The work runs end to end:**
  - A `MOCK` job finished.
  - A file was uploaded to `relay-prod-s3-bucket` through a slip signed with the instance role's
    credentials, and S3 answered `204`.
  - An `import.csv` read the file back from S3 and finished `SUCCEEDED`, with two products.
  - So the role reaches the containers, and no key is kept on the server.
- **A reboot brings it all back.** The boot time changed; SSH answered 9 s after the command and
  `/ready` 6 s later. Every service was back, none had restarted, and the products were still
  there. Phase 11's second exit criterion holds.
- **Memory and disk:** after the reboot, 773 MB of 1.8 GB was in use, the system included. The
  disk holds 8.9 GB, most of it images and build cache. Each build leaves its cache behind, so the
  cache is pruned, or the disk grown, before space runs short.

#### Backups — 11.7

D35 made the database's backups ours. The `backup` service in compose is the Postgres image, so
`pg_dump` matches the server's version, plus the AWS CLI. Its scripts are in `deploy/backup/`.

- **Every night at 03:00 UTC,** `backup.sh` streams `pg_dump --format=custom` to
  `s3://<bucket>/backups/relay-<UTC time>.dump`.
  - It uses the same bucket and the same role: the role already writes anywhere in the bucket.
  - The bucket's lifecycle rule for `backups/` keeps 14 days.
  - At most a day of writes can be lost. Uploaded files and product images are not in the dump;
    they live in the bucket itself.
- **A dump that fails halfway is deleted.** S3 keeps whatever arrived, and a partial dump would
  fail only at the restore, when it is needed.
- **A loop, not cron.** Busybox's `crond` starts its jobs without the container's environment,
  which holds the database's address and password.
- **One on demand:** `docker compose exec backup backup.sh`, before a release whose migration
  drops anything.
- **`restore.sh latest`** (or a key) restores into the database `PG*` names, which must be empty.
  `--exit-on-error` stops at the first table that already exists rather than mixing two states of
  the data.
- **Tested on the laptop first:**
  - a dump restored into an empty database gave the same 10 tables and 24 migrations;
  - a restore over existing tables was refused;
  - an upload with keys that open nothing failed with nothing kept;
  - the schedule waited exactly until the next 03:00 UTC.
- **`STOPSIGNAL SIGTERM`.** The Postgres image stops with `SIGINT`, and the image inherits it. The
  shell catches `SIGINT` and holds it until its `sleep` ends, which can be up to a day away. On
  the server, every stop of the service waited out Docker's timeout and ended in a kill.
  `SIGTERM` ends the shell at once, and `init: true` is needed too: without it the shell is
  PID 1, which ignores `SIGTERM`. Measured: with both, a stop takes under a second; without
  `init`, it waits for the timeout.

**Restore rehearsed on the server, 2026-12-04.**

- **The data:** one account with 5 `MOCK` jobs and an import of 3 products, all made through the
  API.
- **The backup:** `backup.sh` put a dump of 32 499 bytes in the bucket in 2 s.
- **The restore:** a new Postgres with no tables, beside the live one; `restore.sh latest`
  filled it in 3 s, end to end.
- **The comparison:**
  - Each table was compared by its row count and an MD5 of all its rows in order. All 10 were
    equal, `_prisma_migrations` included.
  - Proof the comparison can fail: renaming one product in the copy made `Product` differ, with
    the same count and a different checksum.
- **Afterwards:** the account was deleted, and a fresh backup left the newest one free of it.

Phase 11's third exit criterion holds.

#### A18 on the server — 11.10, 2026-12-04

M10's box stood in for this host's cores (D10, §15.3). This is the one run on the host itself, at
`817f0d3`.

- **How it ran:**
  - The test ran in the build image, which holds the tests, against its own Postgres and Redis
    on a network of their own.
  - It used the prod bucket, through the instance role: `fixtures/a18/` and the test account's
    images, both deleted after.
  - Production's API and worker were stopped for the run, so the test's pair stood in for them
    on the same 2 GB. They were started again after.
- **Passed: 100 of the heaviest images in 5 batches, at concurrency 5, in 41 s.** No stall and no
  retry.
- **Event loop:** at most 168 ms late, p99 25 ms.
- **Redis round trip:** at most 84 ms, p99 34 ms.
  - Both are three to five times the box's (48 ms and 18 ms), and still under the 1 s target: about
    a ninetieth of the 15 s a renewal may be late.
- **A lookup waiting for a libuv thread: at most 991 ms, p99 844 ms.** On 12 cores it was about
  130 ms. Two cores fill the 4-thread pool, so every image download's DNS lookup starts up to a
  second late. A renewal does not wait for the pool (D10), so this is not a stall, and A18 does
  not assert it.
- **The host during the run:**
  - The CPU was 79% busy, with **no steal**: the burstable instance had the credits and was not
    held back.
  - Memory reached its lowest at 266 MB available, and swap at most 263 MB in use. The test's own
    process and its Postgres and Redis came on top of what production holds.

D10's re-measurement on the target host is done: concurrency 5, with renders in-process, holds.

#### Releases — written 2026-12-04

Until now, a release was someone on the server running `git pull` and a build. Now a merge to
`main` releases itself, and the server no longer builds anything.

- **CI builds the images** (`.github/workflows/deploy.yml`):
  - It runs after CI passes, on a push to this repository's `main` only. A pull request from a
    fork, from a branch it named `main`, matches the trigger's branch filter too, so the job also
    checks the event and the repository.
  - On an ARM runner, as the server is, it builds three images: the API and worker, `migrate`, and
    `backup`.
  - They go to GHCR, tagged with the commit and with `main`.
  - So the server keeps only the images it runs, and a `t4g.micro`, which has too little memory to
    build, becomes possible.
- **AWS Systems Manager carries the release.** GitHub is never given SSH: port 22 stays open to
  one address only.
  - The job takes an AWS role through GitHub's OIDC token. The role trusts only this repository's
    `main`, and no AWS key is stored in GitHub.
  - The repository signs its token with GitHub's immutable subject, which names it by id as well:
    the trust policy's `sub` is `repo:ArtemRozzhivin@91954776/relay-api@1419363853:ref:refs/heads/main`.
    The name alone is refused, and a repository made under the same name after a rename would not
    match.
  - That role may send exactly one command document, `relay-release` (`deploy/ssm-release.yml`),
    to exactly this instance.
  - The document takes a full commit hash and nothing else (`^[0-9a-f]{40}$`). It fast-forwards
    the server's checkout to that commit, then runs `deploy/release.sh`.
  - So a stolen workflow can at worst release a commit already on `main`.
- **`release.sh`** writes `RELAY_TAG=<commit>` into `.env`, pulls, and runs `up --wait`. migrate
  runs first, and a failed one leaves the running containers as they were. It then prunes the
  images no container uses.
  - Rollback is `release.sh` with an earlier commit; GHCR keeps every release's images.
- **The workflow then checks the live API:** `/ready` must answer within two minutes, or the
  deploy fails where it can be seen.
- **The instance role gains `AmazonSSMManagedInstanceCore`,** which the agent needs to register.
  Ubuntu's image already runs the agent.
- **Building by hand stays possible:** `compose.build.yml` adds the build sections back, for a
  rehearsal or a release CI cannot make.

---

## 16. Open decisions register

Every decision in this document is either **DECIDE NOW** or **DEFERRED with a named trigger**.
A decision with a trigger is deferred on purpose; a decision with a blank line and no trigger is
merely missing. The distinction is the point of this register.

**A decision made before its consequences are observable is a guess recorded as a fact.** These
are deferred because the phase that forces each one is also the phase that supplies the evidence
to settle it.

### Decide now — before phase 4 code · **all resolved**

| # | Question | Why it cannot wait | Section |
|---|---|---|---|
| D1 | ~~Idempotency key: who mints it, what scope~~ **DECIDED** — client header, per-user, no expiry | — | §7.1 |
| D28 | ~~A reused key with a different body~~ **DECIDED 2026-11-03** — `422 IDEMPOTENCY_KEY_REUSED`; a body hash as a check, not as the key | — | §6.3 |
| D4 | ~~Status in Postgres, Redis, or both~~ **DECIDED** — Postgres only | — | §4 |
| D5 | ~~Persist/enqueue ordering~~ **DECIDED** — commit-then-enqueue in ph5, outbox in ph6 | — | §7.7 |

### Deferred — each waits for its trigger

| # | Question | Trigger that forces the call | Phase |
|---|---|---|---|
| D7 | ~~Claim guard; crash reconciliation; authoritative attempt counter~~ | — | **DECIDED (phase 6)** — claim `QUEUED`/`RUNNING`; BullMQ redelivery reconciles; `Job.attempts` is authoritative. §7.6 |
| D6b | ~~What a dead letter physically is~~ | — | **DECIDED (phase 6)** — `DEAD_LETTERED` + `error` on the `Job` row. §4.6 |
| D8 | ~~Who emits the WS event; how it crosses the process boundary~~ | — | **DECIDED 2026-10-26** — the worker `PUBLISH`es a domain event to `relay:job-updated`; the API subscribes on a duplicated connection and fans out to `user:<userId>`. §9.3 |
| D6a | One queue, or one per job type | A real job type measured waiting behind another for longer than its caller accepts | 10 — **decided for `ai.enrich`** (PD): `relay-ai`, forced by the provider's rate limit. The rest **measured and not split** (2026-12-01): `CHARGE` waited p95 92.9 s behind `MOCK`, but those are the test types. §8.1 |
| D3b | Add an explicit `RETRYING` state? | The status stream proves unreadable without distinguishing "never run" from "waiting after failure #2" | 7 |
| D10 | ~~Worker concurrency tuning; sandboxed processors~~ | Measured event-loop blocking in the worker | **DECIDED 2026-11-09** — concurrency 5, renders in-process; image work leaves the event loop alone, measured below. **Re-measured 2026-12-01** on the box's two cores: holds, the loop at most 48 ms late. **On the server 2026-12-04** (`t4g.small`): holds, loop at most 168 ms, Redis 84 ms, no stall. §15.4 |
| D11 | ~~A dead-letter re-drive API beyond `POST /jobs/:id/retry`~~ | The first real dead letter that needs bulk handling | **DECIDED** — filtered, bounded per call, published through the outbox. Inspection **built 2026-11-18**: `GET /jobs/dead-letters` |
| D12 | Status cache in Redis | A **measured** slow `GET /jobs/:id`. Never before | — |
| D13 | socket.io Redis adapter + sticky sessions | A second API instance | 11 |
| D14 | ~~Cursor pagination~~ | A list endpoint where offset pagination measurably hurts | **DECIDED 2026-11-09** — keyset cursors on `/jobs` and `/products`, measured below; `/jobs/dead-letters` since 2026-11-18 |
| D15 | ~~Job types beyond `MOCK` / `CHARGE`~~ | A real use case | **DECIDED 2026-10-26** — the real-job proposal is that use case: `import.csv`, `image.process`, then PD–PE (below) |
| D16 | ~~Do replays bypass the rate limiter?~~ | A client retrying with the same key gets `429` for a job already accepted | **DECIDED 2026-11-13** — no: a replay counts like any request, and its retry after `Retry-After` is answered with the accepted job. Below |
| D39 | ~~Who names the instant a fixed set of dead letters ends at~~ | A client guesses it from its own clock (#41) | **DECIDED 2026-12-21** — the server, as the counts' `settledBefore`: its own clock less how long a dead letter can take to commit after its `finishedAt`. That is stamped before the finish's transaction has a connection, which waits up to 2 s for one and then runs up to 5 s before Prisma rolls it back; the two are written out as `FINISH_TRANSACTION`, Prisma's defaults, so `settledBefore` cannot drift from them. With 1 s of allowance for the commit's own round trip, 8 s. A client's clock no longer enters into it. It holds while the worker that stamps `finishedAt` and the API that reads the clock keep the same time, as they do on one host. The cost: a job that died in the last 8 s is counted but falls outside a set ending at `settledBefore`, so a Retry all right after a failure leaves it to the next. Closing that would mean stamping `finishedAt` by the database's clock at commit, in every finish: not done. §6.2 |
| D38 | ~~An export answered at once, or made by a job~~ | A seller takes the catalog back to their store (#38) | **DECIDED 2026-12-21** — at once, streamed: a store holds at most 5 000 products, which take under a second and a few megabytes held, and the client gets the file from the request it made, not from a job it polls and a signed link it then fetches. An `export.csv` job writing to S3, as the import's error report is, would scale past any catalog Relay allows and survive a dropped connection, at the cost of a job type, a bucket object, a cap and a link to sign; the trigger to move is a catalog limit that makes the request slow. Cells a spreadsheet would run as a formula are escaped with a `'`, which the import takes off, so the file is both safe to open and still importable as it is; the cost is a seller's own leading `'` before one of those characters, which the import now drops. §6.3g |
| D37 | ~~A product's photo, or its enrichment, first?~~ | PK shows the model the photo | **DECIDED 2026-12-17** — the photo first, in a pipeline: the import gives a product whose image is still to be made to its image batch only, and that batch hands it on to be enriched once the image is concluded (§6.3e). Run side by side, as before, a product would often be enriched before its photo existed, then read `PENDING` and be asked again: two requests, and the first one's answer from text alone. The cost: an image product's enrichment waits for its image batch, and an image batch that dead-letters, or is cancelled, leaves its products unenriched until next named, since a re-drive no longer holds a place in the pipeline. A job fans out once, so a retried import cannot plan a second batch for products its image batch has handed on. `ai.enrich` on its own uses a photo that is ready and waits for none. |
| D36 | ~~Where the enrichment's new fields live~~ | PK adds nine | **DECIDED 2026-12-17** — nine columns on `Product`, two of them Postgres enums, not one JSON column: the database holds `gender` and `ageGroup` to their values as it holds `category`, and a later filter by brand or color is a plain query. The generated description has a column of its own and never goes in `description`: the seller's text stays theirs, `description` is in the enrichment hash, so writing it would make the product read as changed, and a re-import of the same file would erase it. §4.7, §6.3d |
| D35 | ~~Managed Postgres, or on the server~~ | Phase 11 buys the host | **DECIDED 2026-12-04** — on the server, beside the API. Neon's free hours run out by day 17 because the outbox relay reads the database every second; the other managed options are paid or keep no backup we can restore. Backups and the restore become ours (11.7). §15.4 |
| D34 | Refuse new work while the backlog is deep? | A backlog that could approach what Redis holds — about 1 KB a waiting job, so a few hundred thousand in 512 MB — or callers for whom a long wait is worse than a refusal | **DEFERRED 2026-12-01** — measured in 10.5b: past the ceiling the excess waits in the queue or slows the submit; nothing is lost and no submit fails. §15.3 |
| D33 | ~~A real language model, and what limits its spend~~ | The demo (PH) would show the fake | **DECIDED 2026-11-26** — Claude, opt-in, built before M10 (PJ). What a public deployment may spend: **decided 2026-12-09**, nothing. It stays on the fake until PI limits each account's spend. Below |
| D32 | ~~Limits on the work an account can put on S3~~ | Registration is public and `POST /uploads` signs without limit | **DECIDED 2026-11-11** — planned now, built in phase 8 (M8.3). **Built 2026-11-16** (§15.2). Below |

### Forced earlier than planned by the real-job proposal

Three decisions above were deferred to later phases. The proposal supplies their triggers sooner,
so they move:

| # | Was | Now | Why the trigger arrives early |
|---|---|---|---|
| D6a | phase 10 | **Phase D** | `ai.enrich` needs a BullMQ `limiter` and low concurrency of its own. A limiter is per-queue, so an LLM queue separate from `relay-jobs` is forced by the rate limit, not by a starvation measurement |
| D10 | phase 10 | **Phase C** | `sharp` runs on the libuv threadpool (4 threads by default), so image batches are the first work that could starve the worker of something other than its event loop — measured in Phase C, below |
| D11 | phase 8 | **Phase A** | §3.4 asks for bulk retry by filter in the same phase as the handler registry |
| D14 | — | **Phase B** | §5.3 asks for cursor pagination on `/jobs` and `/products`; a 20 000-product catalog is the list where offset paging starts to hurt |
| D15 | v2 | **now** | "job types beyond `MOCK`/`CHARGE`" was deferred until a real use case appeared. This proposal *is* that use case, and D21–D27 below are what it turns out to require |

### Decide now — before Phase B code · the real-job proposal · **all resolved 2026-10-26**

| # | Question | Why it cannot wait | Decision |
|---|---|---|---|
| D21 | ~~Is `Job.type` a Postgres enum or a string owned by the handler registry?~~ | Phase A's registry is the thing that decides it, and either answer is a migration | **DECIDED** — string + registry; closed set kept in one `JOB_TYPES` tuple |
| D22 | ~~What statuses does the proposal add, and where does `completed_with_errors` live?~~ | It changes the state machine M6 hardened | **DECIDED** — `CANCELLED` + `cancelRequested` on `Job`; `DEAD_LETTERED` keeps its name; `completed_with_errors` on `Pipeline` only |
| D23 | ~~Who owns a job no HTTP request created?~~ | `Job.userId` is `NOT NULL` and `(userId, idempotencyKey)` is what A1 rests on | **DECIDED** — `userId` stays `NOT NULL`; children get server-minted deterministic keys; webhooks are not `Job` rows |
| D24 | ~~Fan-out via BullMQ `FlowProducer`, or our own rows through the outbox?~~ | Phase B's import triggers the fan-out; the schema differs per answer | **DECIDED** — our own rows through the outbox; `pendingChildren` counter. **Built** in PE (E.2, E.3), §6.3e |
| D25 | ~~Where does progress live and how often is it written?~~ | Phase A writes it; `GET /jobs/:id` has to answer it after a reconnect | **DECIDED** — `progress Json?` on `Job`, ownership-guarded |
| D26 | ~~Does a re-drive resume from a checkpoint or restart from zero?~~ | `redrive()` currently clears `result` and resets `attempts` | **DECIDED** — resume from the checkpoint; `?from=start` to restart |
| D27 | ~~A second ledger for quota, or reuse `SideEffect`?~~ | Phase B's checkpoint and Phase I's quota would otherwise invent two | **DECIDED** — reuse `SideEffect`, `effectKey = '<jobId>:quota:<batchIndex>' |
| D29 | ~~Object storage: an emulator or real S3, and a presigned PUT or POST?~~ | B.1 needs a bucket, and MinIO's community images are gone | **DECIDED 2026-11-04** — real S3 in every environment, a bucket and a least-privilege IAM user each; presigned **POST** |
| D30 | ~~What does an import do to products already there, or missing from the file?~~ | B.2's upsert encodes the answer | **DECIDED 2026-11-04** — the newer file wins, nothing is deleted, currency is a required column |
| D31 | ~~Does an image that cannot be made fail the job?~~ | C.3's handler and A17 encode the answer | **DECIDED 2026-11-09** — no: the product is `FAILED` and the job succeeds; a transient failure fails the attempt only after the rest are done, and on the last attempt is recorded `FAILED` too |

**D21 — `Job.type` becomes a string, with the registry as the authority.**
An enum makes every new job type a migration, which defeats §3.1's whole point that adding a type
is adding a provider. `type` never decides authorization or correctness, and the registry lookup
fails closed: an unknown type is a `400` at submit and a refusal in the worker. The contract stays
closed at the edge by deriving the Zod union from a single `JOB_TYPES` tuple, so TypeScript still
sees a literal union and a typo in a handler is still a compile error.

**D22 — add `CANCELLED`; keep `DEAD_LETTERED`; `completed_with_errors` is not a job status.**
Cancellation is two-phase, so it is *two* fields: `cancelRequested Boolean` while the job is still
`RUNNING` and winding down, and `CANCELLED` as the terminal status it exits to. `CANCELLED` joins
`TERMINAL`, and `claim()` refuses it with no change to `claim()` itself — strictly because `claim()`
matches `status IN ('QUEUED','RUNNING')`, so any status outside that set is refused.
`DEAD_LETTERED` is not renamed to `failed`: "failed" is ambiguous between *this attempt failed* and
*we gave up*, and that ambiguity is exactly what the M6 machinery is written to distinguish. The
dashboard may label it anything it likes.
A job that imported 19 800 of 20 000 rows **succeeded** — the bad rows are data in `result`, not a
status. `completed_with_errors` is an aggregate over children and belongs on `Pipeline`; putting it
on `Job` would force every consumer of job status to handle a value the engine never produces.

What the implementation settled:

- **The API sets the flag with one statement covering `QUEUED` and `RUNNING`.** Checking "queued?"
  then "running?" as two statements loses requests: a retry moves the job from `RUNNING` back to
  `QUEUED` between them, and both checks miss. With one flag as the single source of truth, the API
  then finishes a `QUEUED` job itself, and every other path respects the flag.
- **A cancel never strands a job.** The worker checks the flag *before* claiming, so a retry
  scheduled after the request, or a redelivery after a crash, becomes `CANCELLED` without running
  the handler again.
- **The handler acknowledges by throwing `JobCancelledError`**, never by returning — an early
  return would be recorded as `SUCCEEDED` with half the work done. A handler with a single atomic
  effect (CHARGE) never checks and simply runs to completion, which is the honest answer to a
  cancellation it has no safe point to honour.
- **A cancel that came too late is a `409`, not a `202`.** The replay analogy (§6.3) holds only
  for a job already `CANCELLED`: there the earlier request really did succeed, and a client
  retrying it must not see an error. A job that *succeeded* or was *dead-lettered* finished in
  spite of the request, and a `202` would make the caller read the body to learn its cancel had
  no effect — for a charge, that the money moved.
- **The capability is `shouldStop()`, not `isCancelRequested()`.** It is also true when the
  attempt has lost the job, and while the worker shuts down (§7.6a), so a handler has one question
  to ask at a boundary rather than three.

**D23 — `userId` stays `NOT NULL`. Two different problems were being conflated.**
Fan-out children (`ai.enrich`, `image.process`, `pipeline.finalize`) *do* have an owner: the user
whose import created them. They keep `userId` and get a **server-minted deterministic** idempotency
key — `pipeline:<pipelineId>:enrich:<batchIndex>` — which means the `(userId, idempotencyKey)`
constraint that protects A1 now also makes the fan-out itself idempotent, for free. Re-running a
fan-out cannot duplicate a batch.
`stripe.event` is the genuinely ownerless case, and the answer is that it is **not a `Job`**. It has
its own table with its own dedupe (`StripeEvent.eventId`), and the queue job carries that row's id.
Making `userId` nullable to accommodate one caller would weaken the constraint for every other job.

**D24 — the fan-out is our own rows, enqueued through the outbox.**
`FlowProducer` writes parent and children in one Redis call and tracks the dependency itself. That
is a second source of truth for pipeline structure, which contradicts D4; those children bypass the
outbox, so the commit-then-enqueue guarantee A6 exists to prove would not cover them; and their
BullMQ ids would not follow the `${jobId}.${outboxId}` scheme §7.5a just established.
Doing it ourselves is less code than it sounds: `Pipeline.pendingChildren` is decremented in the
**same transaction** as each child's terminal transition, and when it reaches zero that transaction
also writes the parent's outbox row. Parent-runs-when-children-finish becomes a conditional UPDATE
on a counter — the idiom the whole project already uses — and the child-failure policy §3.5 asks
about becomes ours to state rather than a BullMQ flag to look up.

**D25 — `progress Json?` on `Job`, one write in flight and 500 ms between them, guarded by the ownership token.**
Not Redis-only: D4 makes Postgres authoritative, and `GET /jobs/:id` has to answer "how far along"
on reconnect, which is A7's shape. Not a separate table: progress is one current value, not a
history, and a row per update is write amplification nobody reads back.
A progress write is **not** a status transition and must not go through a status set, but it does
carry the same `lease = <claimed lease>` predicate, so a stale worker cannot overwrite the
live one's progress. Note for any future time-based reaper: progress writes bump `updatedAt`, so
its clock must be `startedAt`, never `updatedAt` — the §7.6 sweep asks the queue instead.

The ownership token alone does not make the count monotonic, which A12 also requires: a **retry** is
the live attempt and counts from one again, so without a second predicate it would walk a client's
bar backwards from wherever the failed attempt left it. The write therefore also requires
`progress -> 'processed'` to be at or below the incoming count (at, so a handler can revise its
`message` without advancing), and the status to be `RUNNING` so a write
cannot land on a finished job. The worker keeps an in-memory high-water mark too, seeded from the
claimed row, but only to avoid issuing writes the database would refuse — the predicate is the
guarantee.

A refused write is logged and otherwise ignored. It never fails a job: progress is presentational,
and a handler may report without awaiting, where a rejection would become an unhandled rejection
and take the worker down with it. Because a handler may not await, the processor **flushes** the
context's queued writes before it transitions the job — otherwise the last report of a
fire-and-forget handler lands on a row that is no longer `RUNNING` and the job finishes showing
its second-to-last batch.

Three details the implementation settled:

- **The predicate is `<=`, not `<`.** An equal count is not backwards, and a handler needs to
  revise `message` at a count it has already reached ("validating", "connecting") without
  inventing a fake advance.
- **The write replaces the column, so the worker carries `total` and `message` forward.**
  `JobProgress.total` invites reporting the total once, up front; with a replacing write the next
  batch that omits it would erase the denominator. The context remembers both, seeded from the
  claimed row, so a retry neither re-reports nor erases what an earlier attempt published.
- **A stored value this version cannot read has to be reclaimable.** For a row holding, say,
  `{"phase":"extract"}`, `progress -> 'processed' <= n` is NULL rather than false, so it matches
  no rows and the column would stay frozen for the job's whole life. There is no Prisma filter for
  "this jsonb path is SQL NULL", so the worker — which has already read the value — tells its
  writes to drop the monotonic clause until one lands; a write that failed left the value in
  place. The ownership clause is never dropped.

**D14 — lists page with an opaque cursor, never an offset.**
A page starts strictly after the last item the previous one held — `(createdAt, id)` for jobs,
newest first; `(finishedAt, id)` for dead letters, oldest first; `sku` for products — and the response carries that position as `nextCursor`. Three
things an offset gets wrong: a deep page reads and discards every row before it; a row inserted
mid-scroll shifts the rest, so the next page repeats one already shown; and `total` is a
`count(*)` over every matching row on every page. Measured on the last page of 20 000 rows,
locally: products **6.3 ms** by offset, a sequential scan and a sort of all 20 000, against
**0.019 ms** by cursor, an index range of 20; jobs **1.9 ms plus a 1.9 ms count** against
**0.029 ms**. Both grow with depth by offset and stay flat by cursor.

**Products carry a `total` all the same (2026-12-15).** A store holds at most its plan's products,
5 000 on Pro, so the count is bounded where a job list's is not. Measured over a full store of
5 000, locally: the count **0.54 ms**, a search's count **2.3 ms** (a scan of the account's rows
through two `ILIKE`s), and a search's first page **0.55 ms**. The page still comes by cursor.

The cursor carries the **values**, not a reference to a row. Prisma's own cursor names a row and
skips it with `OFFSET 1`, so once that row leaves the filter — paging `?status=QUEUED` past a job
that has since started — it skips a real row instead. Carrying the values through JavaScript is
why `Job.createdAt` and `Job.finishedAt` hold milliseconds (§4.3), and why `id` breaks ties, which a millisecond
clock makes common. A cursor's length limit is computed from the longest values its position
holds, with JSON's six-character escape of a control character as the worst case, so a list
never refuses a cursor it issued. It is base64url JSON and deliberately unsigned: every list is filtered to the
caller's rows on the server, so an edited cursor moves the caller only through their own data,
and one that does not decode is a `400`. A page reads `limit + 1` rows; the extra one proves a
next page without counting the rest. There is no `total`: a client that needs one asks for it
when it does, not on every page.

**D26 — a re-drive resumes from the checkpoint; restarting is opt-in.**
The checkpoint is neither `result` (which `redrive()` clears) nor `progress` (which is
presentational), so it gets its own column, `Job.checkpoint`, and `redrive()` does not clear it.
It is written in the transaction that commits the batch it describes, under the lease, so it can
neither run ahead of the work nor be written by an attempt that lost the job. Its shape belongs
to the handler, which parses it and starts over from the top if it cannot.
Resuming is safe because the row-level upsert on `(userId, sku)` makes a replayed batch harmless,
and restarting a 20 000-row import from zero is expensive. `POST /jobs/:id/retry?from=start` forces
a restart. This is the same semantic already settled for `effectKey`: a re-drive asks *did this
happen?*, not *do it again*.

**D27 — quota consumption reuses `SideEffect`.**
§10.5 independently arrived at "keyed by `jobId` + `batchIndex`", which is `effectKey`. One
mechanism: `effectKey = '<jobId>:quota:<batchIndex>'`, amount in `detail`, and the `UsageCounter`
aggregate updated in the same transaction as the ledger row. The only work is documenting the
`effectKey` naming convention, which is currently an undocumented `'<jobId>:charge'`.
**Specified 2026-12-09** ([BILLING_SPEC](BILLING_SPEC.md) B6): written `'<jobId>:quota'`, since
each `ai.enrich` job is exactly one batch (D23) and its id already names it.

**D11 — a bulk re-drive is a filter, a bounded transaction, and the outbox.**
`POST /jobs/retry` takes a filter — type, error code, and a window over **when the job was
dead-lettered** (`finishedAt`, half-open, timezone required) — and re-drives one batch of the
caller's matching dead letters per call. Each batch is one transaction that moves the rows to
`QUEUED` **and writes their outbox rows**; the relay publishes them. It does not enqueue
directly, as the single re-drive does: a request enqueueing thousands of jobs would take
seconds, and a crash halfway would leave the rest for the relay anyway. Using the relay from
the start makes the whole operation crash-safe from the moment it commits, and its steady pace
(100 per second, §7.5) turns thousands of re-driven jobs into a ramp instead of one burst
against a downstream that has only just recovered.
Bounded per call (`limit`, max 1000) so no transaction holds thousands of row locks until it
commits; the response's `remaining` tells the caller to call again. A repeated call continues
with the next batch rather than repeating the first, and can never re-drive the same dead letter
twice: the update re-checks `status = 'DEAD_LETTERED'` instead of trusting the ids it selected. A
re-driven job that dies *again* is a new dead letter with a new `finishedAt`, so with no
`deadLetteredTo` it matches again, and a loop run while the downstream is still failing may never
reach `remaining = 0`. Pass `deadLetteredTo` — the time the loop started — to work through a
fixed set.
At least one filter is required — an empty body is what a client bug sends — and `dryRun`
counts without writing. A filter matching nothing answers `202 { redriven: 0, remaining: 0 }`:
the caller asked for a set, and an empty set is a complete answer, unlike a cancel naming one
job that had already finished.
**Inspection — built 2026-11-18 (8.6).** `dryRun` says how many; `GET /jobs/dead-letters` says
which, with each job's `error` and attempts, before anything is re-driven. It is a route of its
own, not more filters on `GET /jobs`: that list is newest-submitted first while a re-drive works
oldest-dead first, and an error code or a window of deaths means nothing for a job still running.
It reads the re-drive's filter through the same function and pages in the re-drive's order,
`(finishedAt, id)` — `id` was added to the re-drive's order for it, since jobs dying in the same
millisecond had come back in no fixed order. What the list cannot show is the caps: the re-drive
leaves a type at its cap out of the query, so later dead letters take that type's places in the
batch, and a type with some room is cut short (D32). Nor is a scroll a snapshot: `finishedAt` is
stamped before the write commits, so a job can land behind a cursor already past it, and a fixed
set is paged with `deadLetteredTo` a few seconds in the past. Unlike the re-drive the list needs
no filter: reading every dead letter changes nothing.
**Counts — built 2026-12-21 (#41).** `GET /jobs/dead-letters/counts` says how many, in all and by
error code, through the same function, so a count is the number of rows the list shows under its
filter. A dashboard had counted with three dry runs, each spending one of the re-drive's 10 a
minute, so opening its Failed jobs page a few times in a minute left Retry all refused; the counts
are a read, limited as one. They also answer `settledBefore`, the instant a fixed set ends at
(D39).

**D28 — a reused key with a different body is a `422`, decided by a fingerprint.**
D1 settled who mints the key, its scope and its lifetime, and never what a replay must match: a
client that reused a key for a different request was answered `202 replayed` with the first job —
told a charge of 5000 was accepted while the 1000 one is what exists. The submit now stores the
SHA-256 of the canonical body (defaults applied, keys sorted) and, on losing the insert, compares:
equal is a replay, different is `422 IDEMPOTENCY_KEY_REUSED` with nothing changed. `422` and not
`409`: nothing is in the request's way; it is unprocessable as what it claims to be, a retry — the
status the IETF `Idempotency-Key` draft assigns to this case. A hash *as a check* is not D1(b)'s
hash *as the key*, which would merge two genuinely identical charges; here the client's key still
decides identity. The comparison runs only after the unique index has picked the winner, so a race
between two bodies is decided by A1's mechanism and the check never reads before it writes. Rows
from before the column are `NULL` and can only be replayed: backfilling would mean reproducing
the application's canonical JSON in SQL byte for byte.

**D29 — object storage is AWS S3 everywhere, and uploads are presigned POSTs.**
The plan named MinIO in compose as the local stand-in; its community edition was archived in 2026
and its images are gone from Docker Hub, and LocalStack now requires an account token. So every
environment uses real S3: a **dev bucket** (laptops and CI) and, at deployment, a **prod bucket**,
each reachable only by its own IAM user whose policy names that bucket alone — a leaked dev key
cannot reach prod. The dev bucket expires uploads, reports and test fixtures by prefix, so tests
never clean those up by hand; product images never expire, so the tests that make them delete
them (§13.4). What this costs is tests that need the network and credentials, accepted because what the
upload tests prove is S3 enforcing a signed policy, which no stand-in proves; `S3_ENDPOINT` keeps
an emulator possible by configuration alone. **POST, not PUT:** a presigned PUT carries no size
limit, so a client could store 5 GB on a link meant for 5 MB and the API would learn only
afterwards, having already paid for it; a presigned POST's policy carries `content-length-range`,
which S3 enforces at the door. The cost is a `multipart/form-data` upload instead of a raw body,
which a browser's `FormData` makes no harder. Credentials come from the SDK's default chain, so a
host with an IAM role needs no key; they are resolved at boot so a missing one fails the deploy.

**D30 — an import adds and updates; it never deletes, and the newer file wins.**
A SKU already in the catalog takes the newer row's values: the store's file is the source of truth,
and a replayed batch writes identical values, so a replay is harmless either way. A SKU the newer
file leaves out is **left alone** — an import is an upsert, not a sync, because a sync turns a
truncated or wrong file into a deleted catalog; deleting products is a separate, explicit act. A
SKU twice in one batch is written once with its last values, the same answer it would get across
two batches. `currency` is a required column of the file rather than a per-account default: a
price without a currency is ambiguous, and a default is a guess the file never made.

**D31 — an image that cannot be made is the product's state; the job still succeeds.**
The plan's first reading had a 404 throw `TerminalJobError` and dead-letter the job. In a batch of
50 that costs 49 products their images for one seller's typo, and a re-drive fails the same way.
So a permanent failure is recorded on the product — `imageStatus = 'FAILED'` and `imageError` —
and the job succeeds with `failed` counted in its result: the split D22 makes for an import, where
bad rows are data in `result`, not a status. A transient failure is passed over rather than
thrown, and the attempt fails only once every product was tried: thrown at once, a host that never
answers would stop the batch at the same product on every attempt and dead-letter the rest
untouched. On the job's last attempt it is recorded `FAILED` like a permanent one: no retry is
coming, and a product left `PENDING` would wait for ever.

**D32 — caps on the work an account can put on S3: planned now, built in phase 8.**
Registration is public, and an upload slip is signed locally, so nothing bounds how many 50 MB
slips one account holds. One upload can also be submitted under any number of `Idempotency-Key`s,
and every such job downloads the whole file — again for its error report, and on every retry. Rate
limits on auth and submit alone bound requests, not bytes. Phase 8 adds a rate limit on
`POST /uploads`; per-account caps on outstanding slips and on unfinished `import.csv` and
`image.process` jobs; an AWS Budgets alarm; and weighs a 1-day `uploads/` lifecycle, which would
also shorten how long a dead import can be re-driven (§6.2). Nothing is deployed, so until phase
11 the risk is latent.

**Built 2026-11-16** (§15.2): 3 unfinished imports, 50 unfinished image batches and 20 upload
slips a day per account, counted under a lock per account and enforced at submit and at both
re-drives. The lifecycle stays 7 days: a day would cut one account's worst case from about 8 GB
to 2, which is cents, and cost every dead import older than a day its re-drive. The budget alarm
(§13.4) covers what per-account caps cannot — many accounts at once, and the downloads one
account's imports make over a day. **Trigger** for a daily allowance of import attempts per
account: the alarm fires. The alarm was set on 2026-11-19, at $5 a month.

**Extended 2026-11-25** (review fixes, R.2). The review found one account could hold the shared
queues: `ai.enrich` had no cap on any path, a pipeline's fan-out wrote every batch with none, and
the import's place freed while its batches ran for days. Now 10 unfinished `ai.enrich` jobs and
one running pipeline per account, and a pipeline's batches holding their place leave the caps
alone. The queues stay first come, first served: one account's largest pipeline still holds the AI
queue while it runs, and others wait behind it. Taking turns between accounts was weighed and left
for later. With the limit of 5 000 products a store (below), a pipeline makes at most 250 AI
batches, so the longest such wait is about twelve minutes.

**Extended 2026-11-25** (review fixes, R.3). `products/` never expires, and nothing bounded what
one account put there: no limit on products, and sizes bounded by width only, so a tall source
made 13 MB of them. Now 5 000 products a store, and each size fitted inside a square, about
1.2 MB a product at worst: a full store holds about 6 GB, some $0.15 a month. Since PI (I.1) the
limit is the plan's: 500 on Free, and on Pro this 5 000, which no plan exceeds
([BILLING_SPEC](BILLING_SPEC.md) B2). A replaced URL's
folder still goes a day after it falls idle (8.8).

**Extended 2026-11-25** (review fixes, R.4). A slip is not spent by its first upload: until it
expires, every `POST` of it stores the file again, each billed as a `PUT`. It lasted 5 minutes and
lasts one now. S3 checks the time when an upload starts, not when it ends — measured: a 5-second
slip whose body took 12 s to send was stored — so a slow 50 MB upload still finishes.

**D33 — a real model: Claude, opt-in, built before load testing.** PD built the interface and a
fake, and 2026-11-24 put a real model after billing (PI), because nothing limits what one account
spends: the AI queue's 20 jobs a minute bound every account together. That left the demo (PH),
which comes first, showing the fake. Now `ClaudeLlmProvider` is built (PJ), off unless
`LLM_PROVIDER=claude`, with Claude Sonnet 5.5 by default. The spend risk is a public server's,
not a developer's: locally the key is the developer's own. Measured (J.2), a batch of 20 on
Sonnet took 1 515 tokens in and 981 out, $0.0128, and 6.5 s. A full store of 5 000 products, 250
batches, costs about $3.20 with Sonnet and, at the same tokens, $0.16 with Haiku and $6.40 with
Opus. An account that kept the AI queue full for a day, 20 batches a minute, could spend some $370
with Sonnet, or $740 if every batch also needed its corrective request. **Trigger:** M11 gives the deployed worker a key. Before that, either a daily AI budget
per account — the cost each job records (D.6) is what it would count — or the deployment stays on
the fake. Whatever is decided, the key's own account limit in the Anthropic Console is the ceiling
nothing in Relay can exceed. **Decided 2026-12-09 (11.9): the deployment stays on the fake.**
`deploy/compose.yml` sets `LLM_PROVIDER=fake`, and the server holds no key. Anyone may sign up
there, so a key waits for PI's per-account limits. **Since PI (2026-12-14):** compose takes
`LLM_PROVIDER`, `ANTHROPIC_API_KEY` and `AI_DAILY_BUDGET_USD` from `deploy/.env`, the fake still
its default, and the key goes to the worker alone. The switch waits for the Console limit (I.6).

**D16 — a replay counts against the rate limit.** The limiter runs before the handler, so it
cannot tell a replay from a new submit without a database read in front of it — the read the
limit exists to bound. Nothing is lost by counting it: a client refused `429` for a replay retries
after `Retry-After` with the same key and is answered with the job already accepted (D1).

**D10 — image work does not stall the worker: concurrency stays 5, renders stay in-process.**
First written as: `sharp` fills the 4-thread libuv pool, which delays all async I/O, BullMQ's lock
renewal included. Measured, half of that holds. The pool does fill: five loops rendering the
heaviest image the limits allow — a 35 MP PNG under a megabyte — make a lookup of `localhost` wait
127–144 ms instead of about 1. But a renewal is one Redis command on an open socket, and sockets
are polled by the event loop, never served by the pool: the Redis round trip stayed at 3–5 ms and
the event loop's worst delay at 12–18 ms, against the 15 s a renewal may be late before the lock
lapses. What a full pool does delay is the guard's lookup before each download, by a fraction of
a second out of its 15 s. End to end (A18) — five batches of 20 such images through the real
worker and real S3 — no run had a stall, the event loop's worst delay was 33 ms and Redis's
14 ms. The pool's worst wait there ranged from 31 ms to 2.2 s across runs: over a slow
connection a lookup waiting on the network holds a pool thread too, and the few downloads that
reached their 15 s timeout were retried — the C.3 path, not a stall. What does
stall the worker is its main thread blocked — a synchronous decoder, a CPU loop in JavaScript —
and A18 fails on exactly that: one 40 s freeze gave 5 stalled jobs. So `WORKER_CONCURRENCY` stays
5, no sandboxed processor, `UV_THREADPOOL_SIZE` at its default. Measured on a 12-core machine; a
1–2 vCPU host shares its cores between libvips and the event loop, which this does not
reproduce, so phase 10's load test repeats it on the target host.

Repeated 2026-12-01 with the worker on the load box's two cores (10.6b): `relay-api:load` pinned
to them, Postgres, Redis and the API outside. Three runs, 100 images each in about 22 s, no stall
and no retry; the event loop at most 48 ms late against 33 ms on twelve cores, Redis at most 18 ms,
the lookup's wait 105–130 ms, the worker at most 1.4 of its 2 cores. Concurrency 5 holds there.
The API and Redis would share those cores on the real host; phase 11 runs A18 once there (11.10).

**Rule this register enforces:** write in detail only what a test in the next two phases could
falsify. Everything else is a trigger, not a design.

---

## 17. Phase map

All eleven phases are v1. Each closes on a demonstrable, runnable state. Broken into tasks in
[`IMPLEMENTATION_PLAN.md`](./IMPLEMENTATION_PLAN.md).

| # | Phase | This spec's sections | Done when |
|---|---|---|---|
| 1 | Nest setup on Node | §3, §11, §13 | App boots; config fails fast on a bad env; Postgres + Redis up via compose |
| 2 | Auth as Nest primitives | §4.1–4.2, §6.2 | Register/login/refresh work; `JwtAuthGuard` + `RolesGuard` via `APP_GUARD` |
| 3 | The cross-cutting trio | §6.1, §6.4, §10.2, §12.1 | Every response is enveloped; every error mapped; every log carries a request id |
| 4 | Jobs API, synchronous stub | §4.3, §5, §6.3 | `POST /jobs` persists and marks `SUCCEEDED` inline. No queue yet. State machine guarded |
| 5 | Queue + worker | §3, §8, §10.1 | Worker is a separate process; `QUEUED → RUNNING → SUCCEEDED` flows. **A2, A8 pass** |
| 6 | Reliability | §7, §4.4, §4.5 | Idempotency both layers, backoff + jitter, dead letter, outbox. **A1, A3, A4, A5, A6 pass** |
| 7 | Realtime | §9 | Client sees live status; auth on connect; **A7 passes** |
| 8 | Observability & hardening | §12, §15 | Metrics from both processes; rate limiting; logs join across the process boundary |
| 9 | Test harness & CI | §14, §15 | A1–A7 automated; CI green from a clean checkout |
| 10 | Load | §14, §15 | **A9 passes**; D6a closed with measurements; D10 re-measured on the target host |
| 11 | Deploy | §3, §11, §15 | HTTPS on a real domain; reboot-safe; restore rehearsed |

Phase 5 is the largest structural change; phase 6 carries the system's core risk. Both are
scheduled with proportionally more time than the phases around them. Phase 9 precedes phase 10
because an unautomated assertion cannot be checked under load, and phase 10 precedes phase 11 so
the deployment is sized against measured numbers.

---

## 18. Changelog

A spec line that survives contact with code should be **edited, not defended**.

| Date | Change |
|---|---|
| 2026-09-01 | v0.2 — phases 8–11 brought into v1 scope (§15, §17). Testing stated as a standing practice across all phases, not a phase-9 activity (§14). |
| 2026-10-16 | Queue renamed `relay:jobs` → `relay-jobs`: BullMQ v6 rejects `:` in queue names (§8.1). |
| 2026-10-19 | `CHECK (attempts <= maxAttempts)` dropped as unsatisfiable (§4.3). Corrected 2026-10-24: the cause is that our counter counts deliveries and BullMQ's counts failures, not that stalls enlarge BullMQ's budget. |
| 2026-10-19 | No custom backoff strategy needed: `backoff.jitter` is built into BullMQ's `exponential` strategy (§7.4). Verified in `backoffs.js` — `jitter: 1` gives a delay uniform in `[0, 2^(n-1) · delay)`. |
| 2026-10-24 | §7.6 — a job past `maxStalledCount` is failed **without `process()` running**. The worker now finalises such jobs from the `failed` event gated on `finishedOn`; `deadLetter()` accepts `QUEUED` as well as `RUNNING` so an abandoned row can still reach a terminal state. |
| 2026-10-24 | §7.2 — `redrive()` now writes its own `Outbox` row inside the transition transaction. The commit-then-enqueue gap A6 exists to prove was closed for `submit()` only. |
| 2026-10-26 | §7.5a — the queue entry is now keyed by the outbox row, not the job. A job-scoped id let a re-drive silently deduplicate against a still-locked earlier delivery, enqueue nothing, and be marked published. |
| 2026-10-26 | §15.1 — the phase 9 test design: three tiers, condition-based waiting, no coverage threshold and why, plus the three harness defects that had made assertions pass without proving anything. |
| 2026-10-26 | §14 — A11–A26 registered for phases PA–PF, each with its deciding query. `IMPLEMENTATION_PLAN.md` gains the PA–PI product track. |
| 2026-10-26 | §9.1, §9.2a, D8 — **decided**: Redis pub/sub bridges worker → API; delivery is at-most-once and events bypass the outbox because a lost event is recoverable by re-reading the job. Socket auth moved to handshake middleware. A7 extended to assert the loss *and* the recovery. |
| 2026-10-26 | §16 — D21–D27 **decided** for the real-job proposal. D15 ("job types beyond `MOCK`/`CHARGE`") is the decision it fires; D6a, D10, D11 and D14 move earlier because the proposal supplies their triggers sooner. |
| 2026-10-26 | §1 scope, §9 — no frontend of any kind is in scope, including the static demo page. A7 is verified by a scripted socket client so it can run in CI; the dashboard is a separate deliverable. |
| 2026-10-26 | §7.3 — the attempt number is the worker's **ownership token**. `succeed`, `requeueForRetry` and `deadLetter` all require `attempts = <the attempt that claimed>`, so a worker that lost a job while still running it cannot write over whoever holds it now. `succeed` also accepts `QUEUED`, because a refused `succeed` is unrecoverable: the work is done and no later delivery exists. |
| 2026-10-27 | §4.3, §6.4, §10.1 — brought in line with the code: `Job.type` is `text` (D21, its migration drops the enum); validation is strict at the edge and lenient in the worker's re-parse, because an additive payload change must not dead-letter queued jobs; the module tree names the modules that exist, with `JobCoreModule` as the shared domain both roots import. |
| 2026-10-27 | §4.3, D25 — `Job.progress` added, written under two predicates rather than one: the attempt token stops a stale worker, and a `processed <` comparison on the jsonb path stops a retry from counting from one over a higher stored value. A progress write never fails a job. |
| 2026-10-28 | §2, §6.3 — the `MOCK` row described a handler that no longer exists, and `steps` was an undocumented field on the submit body; payload ranges and defaults are now listed per type. §13.4 gains the two commands a schema change requires, since `src/generated/` is gitignored. §14's A12 row said "across the job's life" while a re-drive clears progress. D25 records three things the implementation settled: `<=` not `<`, the worker carrying `total`/`message` forward over a replacing write, and how a stored value this version cannot read is reclaimed. |
| 2026-10-28 | §9.2 — `job.updated` carries `progress`, and progress emits are throttled to one per job per 500 ms with the last one always sent. The window governs the database write too: one clock, one staleness window, and it also bounds the write amplification a client could ask for with `steps: 100`. A12b registered for both halves. |
| 2026-10-28 | §5, §6.2, §9.2, D22 — `CANCELLED` and `cancelRequested` added, with `POST /jobs/:id/cancel`. The API may finish only a `QUEUED` job; a `RUNNING` one is finished by the worker when its handler stops at a boundary. The worker checks the flag before claiming, so a cancel never strands a job and a retry never re-runs a cancelled handler. A cancel of a job that already succeeded or was dead-lettered is `409 JOB_ALREADY_FINISHED`; only an already-cancelled job answers `202`. §4.3's `progress` row corrected to `<=`. |
| 2026-10-28 | §6.2, §14, D11 — **decided**: `POST /jobs/retry` re-drives dead letters by type, error code and dead-letter window, one bounded batch per call, writing outbox rows in the same transaction so the relay publishes them. A5c registered. The dead-letter error codes are one list the worker's writes are checked against at compile time. |
| 2026-12-21 | §6.2, D11, D39 — `GET /jobs/dead-letters/counts` counts the caller's dead letters, in all and by error code, under the list's filters less `errorCode`, at the read routes' rate limit instead of the re-drive's 10 a minute (issue #41). Every code is in the answer, 0 when none died with it; the four counts come from one snapshot. It also answers `settledBefore`, about 8 s back by the server's clock: every dead letter that died before it has committed, so sent as `deadLetteredTo` it names a fixed set without a client's guess. The finish transaction's 2 s wait and 5 s run, Prisma's defaults, are now written out, as `settledBefore` is drawn from them. |
| 2026-12-21 | §6.2, §6.3b, §6.3g, D38 — `GET /products/export` answers the catalog as one CSV file (issue #38): the list's filters, its order, every page; the import's six columns first so the file imports back as it is, then the enrichment as the list reports it and the image status. Streamed 500 products at a time, no link signed. Cells a spreadsheet would run as a formula get a `'`, which the import now takes off. The import also leaves a row that already holds the file's values as it is, `updatedAt` included, where it rewrote every row: so an exported file imported unchanged changes no product. `Content-Disposition` is exposed to CORS. 10 a minute per account. |
| 2026-12-21 | §6.3 — `TOO_MANY_UNFINISHED_JOBS`'s message names the type in words, "CSV import", "image processing" or "AI enrichment", not `import.csv`, and ends "try again when one of them finishes" rather than "send this one when…" (issue #35). The dashboard shows the message as it is, on its submit and Retry buttons alike; the name sits beside the cap in `UNFINISHED_CAPS`, so a capped type cannot be added without one. The code, the 429 and the absent `Retry-After` are unchanged. `POST /jobs/retry` never answers with it: it leaves a capped type's dead letters in `remaining`. |
| 2026-12-18 | §6.2, §6.3d — `GET /products` filters by price, currency, enrichment state and category (issue #32). The enrichment a filter matches is the one the list reports, `PENDING` for an answer made from text or a photo the product has since replaced, or under older instructions; that is decided by comparing a stored hash with the input's, so the list query is SQL, which works the hash out from the row's columns as `hashEnrichmentInput` does (JSON.stringify and `to_json` escape alike) and returns the page's ids, whose rows Prisma then reads. An integration test puts awkward text — quotes, backslashes, control characters, emoji, U+2028 — through both and checks the filter finds exactly what the list reports. The alternatives: reading every product into Node to filter it, up to 25 MB for 5 000 products with long descriptions; or a stored "current input" column, which every write of a name, description or image would have to keep right and an instructions change would leave stale. Prices compare whatever the currency, with `?currency=` to narrow first. Timed with 5 000 products and every filter: some 12 ms a page, 110 ms when every description is 5 000 characters long, the hash's cost; no index helps it. An image-status filter would cost as little, the same way; not asked for. |
| 2026-12-17 | §6.3d — PK measured on the real model (K.9). On Sonnet 5.5 and Haiku 5.5 alike, at effort `low`: the brand, gender, material and size the text gives; the color only the photo shows; no attribute and no description for `Mug` alone; a link and a phone number printed in a photo not copied. A batch of 20 with photos: Sonnet 18.2 s, 12 579 tokens in and 3 689 out, $0.062; Haiku 17.9 s, $0.0038. The key's tier allows 2 000 000 input tokens a minute, so the 20 requests a minute `AI_QUEUE_LIMIT_MAX` allows, about 250 000 tokens, do not reach it. No refusal was seen, so how one looks with photos attached is still unmeasured. |
| 2026-12-17 | §6.3d — photos stop for an account the model keeps refusing (review of #28). Once the model has declined five of an account's requests with photos in a UTC day, its products are asked from their text until the next day: every account's photos go out under the server's one key. Counted per account and day in Redis, which holds nothing that cannot be lost. |
| 2026-12-17 | §6.3e, §14, D37 — review of PK's pipeline order (#29). A job fans out once: a retry after its fan-out committed writes nothing — the import knows by `fannedOutAt`, an image batch by its first batch's key — since a retried import could otherwise plan a second `ai.enrich` batch for products its image batch had handed on, and the model would be paid twice. A cancelled image batch hands nothing on, as a dead-lettered one does not. A23 and A24's rows, the job table and `RELAY_FAULT_AFTER_FAN_OUT` describe the image batch's fan-out. |
| 2026-12-17 | §6.3c, §6.3e, D37 — a pipeline makes photos first (PK, K.8). The import gives a product whose image is still to be made to its image batch only; that batch, once every image is concluded, writes the `ai.enrich` batches for its products not enriched for what they now have, keyed `pipeline:<id>:images:<n>:enrich:<m>`, through the fan-out's transaction, guards and counter. A dead-lettered image batch hands nothing on, nor does its re-drive. A23 adds the image batch's fan-out to the ones that run twice; A24's last batch is one an image batch wrote. No migration. |
| 2026-12-17 | §6.3d, A19 — review of PK's photo (#28). An enrichment's write is conditional on all three image columns the job read, not only when the answer was made from a photo: a job that started before the photo existed no longer replaces an answer a newer one made from it. An answer holding a link, an email, a phone number or markup the product's own text does not is refused and asked again, and the instructions say never to copy text printed in a photo; `[llm:injected]` puts a link in, and A19 refuses it. The "$0.013 a batch" figures are marked as measured before PK, for K.9 to replace. |
| 2026-12-17 | §4.7, §6.3d — `ai.enrich` is shown the product's photo (PK, K.7): the stored `medium` size, read by the worker and sent base64 after the list, under its sku, once `image.process` has made the sizes for the product's current URL. The instructions say what a photo may give — color, pattern, shape, visible parts — and never a material, size or brand. The image's URL joins the enrichment hash, so a photo made or replaced since reads as `PENDING`; a write about a photo is conditional on the image still being made for it. After a refusal the corrective request goes without photos. The version is 4. The fake tags a pictured product `pictured`, and `[llm:declines-photo]` declines a request showing that product's photo. |
| 2026-12-17 | §4.7, §6.3d, D36 — `ai.enrich` reads more than a category (PK, K.1–K.6). Nine columns on `Product` — `brand`, `color`, `material`, `size`, the enums `gender` and `ageGroup`, `seoTitle`, `seoDescription` and `generatedDescription` — set only when `READY`, by one CHECK. The instructions ask for them from the product's text alone, with the facts-only rule; the reply's schema carries them, the check holds each length, and a description for a product that has its own is dropped. The generated description has a column of its own and never goes in `description` (D36). `GET /products` shows them under `attributes`, `seo` and `generatedDescription`. The enrichment version is 3, so every product is asked again the next time it is named. The fake answers each field, and `[llm:overlong]` makes it write an SEO title past its length, which A19 now refuses. |
| 2026-12-15 | §14 — A18 proves its batches ran at once: the most of its five jobs running at one moment, from their `startedAt` and `finishedAt`, must be five, less one per batch retried. It had shown only that none stalled, which a worker running them one by one passes too. 5 at once locally in 22 s; a worker at concurrency 2 fails it. Parked by the review of 2026-11-24. |
| 2026-12-15 | §14 — shared test setup. `trackedAccounts(prefix, server)` in `test/support/http.ts` registers accounts and deletes them all in one call, replacing a wrapper twelve integration specs had copied; `uploadCsv` uploads through a slip, replacing two copies. The assertion harness now deletes every account `signUp()` made when it stops, after its processes are gone; it deleted none. Parked by the review of 2026-11-24. |
| 2026-12-15 | §4.7 — `imageStatus` and `enrichmentStatus` are the enum `Conclusion` (`READY`, `FAILED`), where they were text with a `CHECK`, like every other status. Migration `20261215120000_product_conclusion_enum` converts every row as it is. Postgres re-reads a `CHECK` when its column changes type, and the four that compared a status with `'READY'::text` or `'FAILED'::text` would fail it, so the migration drops them and writes them again around the change; tests check each still refuses what it did. The code before this one writes plain strings, which the enum accepts, so a deploy's overlap is safe (checked by running the integration tests on the old client against the migrated database). Parked by the review of 2026-11-24. |
| 2026-12-15 | §6.3b, §6.3d — one formatter of Zod issues, `describeIssues` in `common/validation`, for a model's reply and an import's row alike: each issue as `path: message`, an import naming only its first. A row's issue always names its column, so its text is unchanged. Parked by the review of 2026-11-24. |
| 2026-12-15 | §6.3b — one way to read an import's file. The import, its error report and its fan-out each built the same stream pipeline over the upload; `readRows(file, consume)` builds it once, and the report's rows go through a pipeline of their own inside it. No behaviour changes; a unit test checks that a reader stopping early destroys the download. Parked by the review of 2026-11-24. |
| 2026-12-15 | §7 — the processor's `run()` split by how an attempt ends. It had been some 240 lines, one `catch` holding the cancellation, the shutdown hand-back, the rate limit and the failure. Each ending is now a method — `endSucceeded`, `endStopped`, `endRateLimited`, `endFailed` — that writes its transition and returns the outcome it is timed under with the queue's answer, and `tellQueue` gives that answer. The outcome is still taken before the queue is told, so a hand-back the queue refuses is timed as one. No behaviour changes; unit tests added for the hand-back and for a success that cannot be written. Parked by the review of 2026-11-24. |
| 2026-12-15 | §6.3e, §10.1 — one owner of the `Pipeline` row. The finalize's read and its once-only write of the final status move from the handler to `JobTransitionService` (`pipelineToFinish`, `finishPipeline`), beside the counter's writes; the handler keeps the summing up, and no handler is given `PrismaService` now. No behaviour changes. Parked by the review of 2026-11-24. |
| 2026-12-15 | §10.1 — one accept flow for a submit and a pipeline. The direct enqueue (§4.5) is `JobPublisher`, which both services inject, so `PipelinesService` no longer injects `JobsService`. The upload check is `isOwnUpload` beside the upload keys, and the replay check `assertSameRequest` beside `requestHash`, each written once. No behaviour changes. Parked by the review of 2026-11-24. |
| 2026-12-15 | §8.4, §10.1 — `JobDeliveryModule`: the job queues and `JobQueues`, built from `QUEUES`, imported by both roots. The list had been kept in five places (`QUEUES`, `JobQueues`' constructor, and each root's `registerQueue` and providers). Parked by the review of 2026-11-24. |
| 2026-12-15 | §6.3d, §7.7 — a model outage reaches the owner in words. A 5xx, no connection, a refused key, a 429 with no `Retry-After` and a timeout had all been "Internal error"; each is now `LlmUnavailableError` or `LlmTimeoutError`, passed on as a `RetryableJobError` naming only a status. A 400 stays hidden: it is Relay's bug. An error can carry a `cause`, and `describeError` prints it after the error's own words. A22 checks the message on the dead-lettered batch. |
| 2026-12-15 | §6.2, §15.2 — `POST /auth/password`, a password change while signed in. It ends every session of the account but the one it answers with, since a password changed because it leaked must not leave the leak signed in. A wrong current password is `403 WRONG_PASSWORD`, not 401, which a client reads as an expired session. A reset by email is not in it: Relay sends no email yet. |
| 2026-12-15 | §6.2, D14 — `GET /products?q=`, and a `total`. A search in the sku or the name, in any case, and how many match on every page. Prisma's `contains` leaves `%` and `_` as LIKE wildcards ("50%" found "500 ml"), so the search escapes them, and the backslash that escapes them. No index for it: a store holds at most its plan's 5 000 products. |
| 2026-12-15 | §4.9, §6.2 — `GET /pipelines`, and `?pipelineId=` on `GET /jobs`. The dashboard had no way to list past runs, or a run's jobs, without a pipeline's id and one request per job. The list pages as `/jobs` does, on a new `Pipeline (userId, createdAt DESC, id DESC)` index, and describes a page in two queries rather than two per pipeline. |
| 2026-12-15 | §9.2 — `job.updated` carries `type` and `pipelineId`, always, `pipelineId` `null` outside a pipeline. A client first hears of a pipeline's batch from this event, and could only invalidate every list it held; now it can place the job. A7 checks both on an event the worker published. |
| 2026-12-15 | §6.2 — `GET /auth/me` back, and the user in the refresh answer. Removed on 2026-11-04 as unneeded; the dashboard needs both: a reload holds only a refresh token, and an account page wants `createdAt` and a role read now rather than from the token. |
| 2026-12-14 | D33 — the server can take the real model (PI, I.6). `deploy/compose.yml` reads `LLM_PROVIDER` from `deploy/.env`, the fake when unset, and passes `ANTHROPIC_API_KEY` and `AI_DAILY_BUDGET_USD` to the worker alone. I.5 done on the server the same day: its webhook endpoint and four settings, then a subscription paid with 4242 and cancelled in the Portal ([BILLING_SPEC](BILLING_SPEC.md) B9). |
| 2026-12-14 | §14 A29 — timed at the queue, not the claim. CI failed it twice, by 108 and 111 ms: the first claim after a worker starts pays its cold start, about 40 ms on a laptop and over 100 on CI, and `startedAt` carried it into the first gap. BullMQ's `processedOn`, stamped as the limiter lets a job go, held 1 002–1 005 ms apart in every local run. |
| 2026-12-14 | §6.2, §6.3d — the review's three questions, answered (PI). A checkout lists the account's subscriptions from Stripe before the lock and refuses one Stripe already holds as Pro, though the webhook has not brought it in. A customer Stripe no longer has, as after the sandbox's test data is deleted, is forgotten with the subscription Relay held of it; checkout makes one in its place under an idempotency key of its own, and the Portal answers `409 NO_SUBSCRIPTION`. A model request that timed out records the most it could have cost, so the day's budget counts it (BILLING_SPEC B6). |
| 2026-12-14 | §4.1, §4.10, §6.2, §6.3b, §7.8, §11, §13.2, §14 A10, §15.2 — review fixes, PI. A sync on the same plan no longer swaps keys: keys already on rank first. A batch the day's budget refuses gives back what an earlier, unanswered attempt took from the allowance (B6). An import's report names the plan its rows were refused under, which the checkpoint now carries. §7.8 records its one exception, the two Stripe calls under the account's lock; §11 its second read of `process.env`, `TEST_JOB_TYPES`. The spec catches up with PI: keys and products per plan, `stripeCustomerId` and `disabledAt`, the billing routes' rate limits, `stripe` 23.x. |
| 2026-12-14 | §11, §15 — billing live in Stripe's sandbox, locally (PI, I.5, its first half): subscribe, cancel in the Portal, the period's end and a resent event, each through a real Stripe and the local webhook ([BILLING_SPEC](BILLING_SPEC.md) B9). `STRIPE_SECRET_KEY` refuses a live key at boot. `deploy/compose.yml` passes the four Stripe settings to the server's processes, empty by default, so billing stays off there until its `.env` has them. |
| 2026-12-11 | §6.2, §8.1, §10, §11 — Stripe's webhook and the sync (PI, I.4). `POST /billing/webhook` verifies the raw body (`rawBody: true` in `APP_OPTIONS`, which `main.ts` and the tests share), stores a plan-changing event once in `StripeEvent`, and queues it on `relay-billing` with the row's id as the entry's. The worker's `BillingProcessor` lists the customer's subscriptions from Stripe under the account's lock, writes `Subscription`, applies the plan to API keys, and marks the event processed: nothing of the event is read but its customer, so order and repeats do not matter. `STRIPE_WEBHOOK_SECRET` required with the key. |
| 2026-12-11 | §6.2, §11 — billing's routes (PI, I.3): `GET /billing`, `POST /billing/checkout` and `POST /billing/portal`, a login's only, Stripe behind a gateway the tests replace. `User.stripeCustomerId`, made under the account's lock. `STRIPE_SECRET_KEY` turns billing on, with `STRIPE_PRICE_PRO` and `BILLING_RETURN_URL` then required. Configuration is read from the validated values only (`skipProcessEnv`): a setting the schema read as unset, a blank one, had come back as its raw `''`, so a blank `AI_DAILY_BUDGET_USD` would have refused every batch. Register and login name the user's fields one by one, so a new column such as the Stripe customer is never answered by accident. |
| 2026-12-10 | §6.3d, §11, D27, D33 — what the model may spend (PI, I.2). `ai.enrich` takes a batch's products from the account's monthly allowance before asking, whole or not at all, through `SideEffect` `<jobId>:quota` and `UsageCounter`, under the account's lock. Each request's cost is added to `AiSpendDay`, and `AI_DAILY_BUDGET_USD`, required with `LLM_PROVIDER=claude`, is checked before every request. A refused batch's products fail with the reason. |
| 2026-12-09 | §6.3f, D32 — plans and their limits (PI, I.1). `Subscription` holds an account's plan, Free when there is none. The store's product limit and the API key limit are the plan's, read inside the transaction that acts on them, under the account's lock: 500 products and one key on Free, 5 000 and five on Pro. A downgrade deletes nothing. A store over its limit keeps its products and takes no new sku, and keys past the limit are switched off (`ApiKey.disabledAt`, `403 API_KEY_DISABLED`), oldest kept, and back on after an upgrade. |
| 2026-12-09 | D27, D32, D33 — PI's spec written as [`BILLING_SPEC.md`](BILLING_SPEC.md). Free and Pro ($19 a month), Stripe in test mode. Free: 100 products sent to the model a month, 500 in the store, 1 API key. Pro: 5 000, 5 000 and 5. Pro's store stays at D32's 5 000, since test mode gives Pro to anyone. The plan is written only from a fetch from Stripe, by a sync on Relay's own `billing` queue under the account's lock. The AI allowance is taken through `SideEffect` as `'<jobId>:quota'`, and a server-wide `AI_DAILY_BUDGET_USD`, required with `LLM_PROVIDER=claude`, is checked before every request. |
| 2026-12-09 | §2, §11 — `MOCK` and `CHARGE` are the tests' alone. `TEST_JOB_TYPES`, off by default, decides whether `POST /jobs` takes them; every test tier and the load box switch it on. Off, a submit naming one is a `400`, and neither is in `/docs`, the `type` filters or the metrics. The worker keeps their handlers, so a job made while it was on still runs. The API loads `.env` before any module, as the worker does, since the switch is read as the submit's schema loads. |
| 2026-12-09 | D33 — 11.9 decided: the deployed worker stays on the fake model, and the server gets no key until PI limits each account's spend. M11 done, with 11.6 left out by decision (one API instance). PH done as the README: a diagram, the measured figures, and how to run A3 by its file's name. The compose file starting every service and the demo script were dropped by the owner. |
| 2026-12-08 | §15.4 — 11.11 done: the first release went out by itself, at `8827212`. GitHub built the three images in 3 min and Systems Manager released them in 55 s; `/ready` answered. The role's trust policy names the repository by id: it has GitHub's immutable OIDC subject, and a policy naming it only by `owner/repo` refused the token. |
| 2026-12-05 | §4.1, §6.2, §6.3, §6.3f, §11 — the fixes found after phase 11. Emails are lower-cased on the way in, and a migration lower-cases the stored ones and adds `CHECK (email = lower(email))`, so `Bob@x.com` and `bob@x.com` are one account. `TRUST_PROXY=false` or blank reads as `false`, not unset: `ConfigService` answered an unset value from `process.env`, and Express refused the raw `"false"` as a proxy's address, so the API did not start. `JOB_MAX_ATTEMPTS` removed: it was validated and never read, and a submit's default of 5 is the schema's. `GET /` is a 404, not "Hello World". The spec brought in line with the code: logout takes the access token and revokes every session; the bulk re-drive caps `ai.enrich` too; a submit answers with the whole job; a `read` key has no `GET` on uploads, which have none; a role reaches the token at a refresh too. |
| 2026-12-04 | §15.4 — releases automated. After CI passes on a push to `main`, `deploy.yml` builds the ARM images and pushes them to GHCR, tagged with the commit. AWS Systems Manager then releases that commit on the server: an OIDC role trusted only for `main` may send only the `relay-release` document, which admits only a full commit hash. `release.sh` pins `RELAY_TAG`, pulls, starts the new release, and prunes old images. The server builds nothing; `compose.build.yml` keeps the build for rehearsals. No SSH from GitHub and no AWS key in it. |
| 2026-12-04 | §15.4, §16 — 11.10: A18 on the server, at `817f0d3`. It passed: 100 of the heaviest images in 41 s, with no stall and no retry. The event loop was at most 168 ms late and Redis took at most 84 ms, three to five times the box's but well under 1 s. A DNS lookup waited up to 991 ms for a libuv thread, since two cores fill the pool; that does not delay a renewal and is not asserted. The CPU was 79% busy with no steal. D10 holds on the target host. |
| 2026-12-04 | §15.4 — 11.7: a backup restored. The server's dump of 32 499 bytes, holding an account, 6 jobs and 3 products, went into a new, empty Postgres in 3 s, and all 10 tables matched the live database by row count and checksum. The comparison was shown to catch one renamed product. The backup image stops with `SIGTERM`: it inherited the Postgres image's `SIGINT`, which the shell held until its sleep ended, so every stop ended in a kill after the timeout. |
| 2026-12-04 | §15.4 — deployed at `https://relay-jobs.duckdns.org`, at `04e8e1c`. HTTPS carries a Let's Encrypt certificate. A job, an upload to the prod bucket through the instance role, and an import that read it back all finished. A reboot brought every service back with none restarted: SSH answered 9 s after the command, `/ready` 6 s later, and the data was still there. `ufw` does not guard Docker's published ports, so the security group is their boundary. |
| 2026-12-04 | §15, §15.4, §16 — phase 11's detail, written as it starts. The host is an AWS `t4g.small` in Frankfurt: free until the end of 2026, then about $20 a month, and in the bucket's region. **D35 decided:** Postgres runs on the server, not managed. Neon's free hours run out by day 17 under the outbox relay's once-a-second read, so backups and the restore are ours. `deploy/compose.yml` runs Caddy, the API, a worker, Redis and Postgres, with only Caddy published, the API trusting Caddy's private address, and S3 opened by the instance's role. It was rehearsed on the laptop: HTTPS, a job end to end, WebSockets through Caddy, a forged `X-Forwarded-For` ignored, a worker restarted after it exited, and 400 MB used idle. |
| 2026-12-01 | §8.1, §15.1, §15.3, §16 — 10.6: D6a measured and **not split** — `CHARGE` waited p95 92.9 s behind `MOCK`, but those are the test types, and the API does not change in phase 10; reopened when a real type is measured waiting behind another. D10 re-measured with the worker on the box's two cores: three A18 runs, no stall or retry, the event loop at most 48 ms late, so concurrency 5 holds. `RELAY_WORKER_CPUSET` runs an assertion's worker in the box's image on pinned cores. 10.7 (outbox pruning) deferred. |
| 2026-12-01 | §15.3, §16 — the ceiling, 10.5b, at `a619145`: 100 a second as built, the workers' 10 slots the limit; 300 with 20 slots a worker, where the API's one process is, its p99 past 250 ms at 350 even with pools of 20 — the pool fills when the API stalls, it does not cause it. Past the ceiling the excess waits in the queue or slows the submit; 270 006 jobs, none lost, repeated or refused. `sustained.js` readies a virtual user per submit a second, after k6 itself dropped 3 at 200. D34 (refuse work on a deep backlog) deferred with its trigger. |
| 2026-12-01 | §11, §12.3, §14, §15.3 — the ceiling's method and tooling, 10.5a, written before its runs: the highest rate at which every sustained target holds for two minutes, in two sweeps (the box as built, then 20 slots a worker), with what happens past it kept as the backpressure record. Each process reports its database pool (`relay_db_pool_connections{state}`, `relay_db_pool_waiting`), sized by `DATABASE_POOL_MAX` (default 10, pg's own), and A27 checks both processes do. `load/ceiling.sh` steps the rate; `load/run.sh` seeds two accounts per submit a second and records each run's settings. |
| 2026-11-30 | §15.3 — results, 10.3 and 10.4: the four scenarios at full size at `15e94bf`, kept in `load/reports/`. Every target met but D6a: `CHARGE` waited p95 92.9 s behind the slow jobs, so 10.6 splits the queue. A9 passes, and across 62 402 jobs on two workers none was claimed twice. At 50 a second the box is mostly idle; the burst puts the API's intake near 700 a second and the workers' at about 100, the limit of their slots. `load/run.sh` writes the commit each run measured. |
| 2026-11-30 | §15.3 — the scenarios built, 10.2b: k6 scripts for sustained, burst and starvation (the kill scenario reuses sustained), `load/run.sh` to run one on a fresh box, and `load/collect.mjs` for the targets in the database. What "waiting" counts and which side checks which target are written down. Tried at reduced load only; the full runs follow. |
| 2026-11-26 | §13.1, §13.4, §15.3 — the box built, 10.2a: a `Dockerfile` (one image for the API and the worker, a `migrate` target for the release step, run as `node`, no `.env` inside), `load/compose.yml` (the API, two workers and Redis pinned to two cores and 4 GB; Postgres on four others; its own database), and `load/seed.mjs` (100 accounts with keys from the app's own minting). |
| 2026-11-26 | §15, §15.3 — phase 10 written, 10.1: the box the load runs on (the API, two workers and Redis on two pinned cores and 4 GB, Postgres apart, as the managed one will be), the load (100 seeded accounts under the real rate limits, `MOCK` and `CHARGE` jobs), four scenarios (sustained, burst, kill for A9, starvation for D6a) and their numeric targets, fixed before any run. Phase 11's Dockerfile is built in phase 10, and phase 11 repeats A18 on the real host. |
| 2026-11-26 | §6.3d, D33 — the real model, asked for real (PJ, J.2). `npm run test:live` also runs a pipeline of 24 products through the API and a worker told to use Claude, and checks each category and each batch's recorded cost. D33's assumed tokens are replaced by measured ones: a batch of 20 on Sonnet 5.5 took 1 515 in and 981 out, $0.0128, in 6.5 s, so a full store costs about $3.20. |
| 2026-11-26 | §2, §6.3d, §10.1, §11, §13.2, D33 — a real model (PJ, J.1). `ClaudeLlmProvider` behind `LlmProvider`, chosen by `LLM_PROVIDER` (`fake` by default, and in every test tier), with `LLM_MODEL` (Sonnet 5.5 by default) and the worker's `ANTHROPIC_API_KEY`. The reply is held to a JSON schema and checked as before; a refusal fails the batch's products with its category; a 429 with `Retry-After` pauses the queue, and the SDK retries nothing. The enrichment version is raised to 2, so every product is asked again. `npm run test:live` asks the real model, by hand only. **D33 decided:** built now, before M10, rather than after billing; what a public deployment may spend is decided in M11. |
| 2026-11-25 | §2, §3, §6.2, §6.3, §6.3e, §10.1, §10.4, §11, §15.2 — review fixes, R.6: the docs brought back in line with the code. §2 lists `ai.enrich` and `pipeline.finalize`, and its non-goals no longer rule out the model and the pipeline it builds. §3: the worker serves `/metrics`, calls seller URLs and the model. §6.2: any route may answer `400`, `401`, `429`, `413` or `415`, and `POST /jobs` and `POST /pipelines` `400 IDEMPOTENCY_KEY_RESERVED`; §6.3 gains the `ai.enrich` payload, §6.3e the pipeline's answer, and its timing a full store's. §10.1's module tree is the registered one: the guards in `AppModule`, in their order, and the metrics, throttler and enrichment modules. §10.4's recipe for a job type adds `AI_TYPES` and `UNFINISHED_CAPS`. §11: `process.env` is read through `ConfigService` but for the worker's processor options. §15.2's rate limits gain `POST /pipelines` and the two API-key routes. |
| 2026-11-25 | §15.2 — review fixes, R.5: conventions. The JSON body limit is worked out from the batch and sku limits it follows (60 000 bytes, was a hand-set 64 KB). In the code, one home each for: which statuses are unfinished; whether a product's image or enrichment is about its current input, now used by the product view too; the rendered image format; a unique-key refusal; an outbox row's payload, now checked when read. Pipeline stage names are a type. The image sizes and format sit apart from the renderer, which the keys and the product view no longer import. The larger refactors the review proposed are listed in the plan, under Later. |
| 2026-11-25 | §6.3a, §6.3d, §7.6, §7.9, §11, §12.1, §12.3, D32 — review fixes, R.4: the edges. `TRUST_PROXY=false` reads as unset, `TRUE` is refused like `true`, and an entry Express could not read is refused by name before the API starts — it used to pass and crash the boot. A client's `X-Request-Id` is kept only when it is up to 128 letters, digits and `_.:-`; it is stored on jobs and shown to their owner. An upload slip lasts 60 s, not 300: until it expires every `POST` of it stores the file again, and S3 checks the time when an upload starts, so a slow upload still finishes. The `expiresAt` of a slip and a download link is to the second, as S3 writes its own, so it is never later than S3's. The download guard allows IPv6 only in `2000::/3`, refusing `::/96`, which `ipaddr.js` calls unicast; a redirect to something that is not a URL fails for good; a host none of whose addresses answered is named by its error code, not an empty reason, and no network failure names an address. A busy service's hand-backs are free 20 times a delivery, then each counts as an attempt, and its owner is told the service was busy. The stranded-job sweep logs a row Postgres refuses to finish and goes on to the next; one such row stopped every sweep. |
| 2026-11-25 | §4.7, §6.3b, §6.3c, §6.3d, §15.2, D32 — review fixes, R.3: images and storage. Each size is fitted inside a square, not bounded by width alone: a 1200 × 16 000 source made 13 MB a product in a folder that never expires, and now makes about 1.2 MB at worst. A store holds at most 5 000 products: an import writes a known sku always and a new one while there is room, counted under the account's lock, and reports a row past the limit as invalid, with its line, in the result and the error report. The bytes' format is checked as well as the header, so an SVG or TIFF under an image header is refused; `image/jpg`, `image/pjpeg` and `image/x-png` are accepted. A `FAILED` is never written over a `READY` for the same URL or text. `Product_imageError_only_on_failure` is written with `IS NOT DISTINCT FROM`, so it no longer passes on a NULL status. **New migration** `20261125110000_product_image_error_check`. |
| 2026-11-25 | §6.2, §6.3, §6.3d, §6.3e, §11, §15.2, D32 — review fixes, R.2: one account's share of the shared queues. `ai.enrich` is capped at 10 unfinished per account, on submit and both re-drives; an account runs one pipeline at a time (`429 TOO_MANY_RUNNING_PIPELINES`); a pipeline's batches holding their place no longer fill their owner's caps, which refused the owner's own image submits and the re-drive of the pipeline's own failed batch. The fake model obeys `[llm:…]` only with `FAKE_LLM_DIRECTIVES` on, off by default: any account could pause the AI queue with a product name. |
| 2026-11-25 | §4.9, §6.2, §6.3c, §6.3d, §6.3e — review fixes, R.1: a pipeline finishes with the right status and counts. An `image.process` or `ai.enrich` batch commits each product's conclusion with a tally in its checkpoint, so its result counts every attempt's work and a summary no longer reads 1 image for a batch that made 50 after one retry. A pipeline's `pipeline.finalize` cannot be cancelled (`409 JOB_NOT_CANCELLABLE`); a cancelled one left the pipeline `RUNNING` for good. The fan-out refuses an import asked to stop, and the import looks for a cancel before planning. `Pipeline.fannedOutAt`, stamped by the fan-out, decides `FAILED`: an import that failed after writing its batches no longer fails a pipeline that ran, and one re-driven after giving its place up no longer completes one that never fanned out. **New migration** `20261125100000_pipeline_fanned_out`. |
| 2026-11-24 | §6.2, §6.5, §10.2, §13.2 — the API reference, F.3, which closes PF. Swagger UI at `/docs` and the OpenAPI document at `/docs/openapi.json`, public. Requests documented from the Zod schemas the routes validate with; answers from strict Zod schemas of their own, which a test parses every public route's real answer with. `session` and `apiKey` bearer schemes, the second set by `@AllowApiKeys()` itself; the error envelope as every operation's `default`. The admin routes, `/health`, `/ready` and `GET /` left out. `@nestjs/swagger` 12.1 added. |
| 2026-11-24 | §6.3f, §10.1, §10.2, §12.1, §14 — using an API key, F.2. `ApiKeyGuard`, beside `JwtAuthGuard`, lets in `Bearer relay_…` on the jobs, pipelines, uploads and products controllers (`@AllowApiKeys()`), `read` for a `GET` and `write` for the rest, as the key's owner; `403` on any other route. Looked up by hash on every request; `lastUsedAt` written at most once a minute, not awaited. The request log line names the key's id. A25 and A26 registered. |
| 2026-11-24 | §4.10, §6.2, §6.3f, §10.2, §11 — API keys specified, F.1. `relay_` and 32 random bytes, stored as SHA-256 and shown once; `read` and `write` scopes over jobs, pipelines, uploads and products; only a session manages keys; looked up on every request, so revocation needs no restart; one unrevoked key per account. `POST /api-keys`, `GET /api-keys` and `POST /api-keys/:id/revoke` built, and the operator's `GET /admin/api-keys` and `POST /admin/api-keys/revoke`, the first admin routes, which register `RolesGuard`. `API_KEYS_ENABLED` turns keys off. **New migration** `20261124100000_api_key`. |
| 2026-11-24 | §6.3d, §6.3e, §14 — a failed batch, E.4, which closes PE. `[llm:down]` added to the fake: a provider down fails the attempt, and the batch is dead-lettered once its attempts are spent. A22 registered: the pipeline ends `COMPLETED_WITH_ERRORS`, and a re-drive of the batch fixes its products without reopening it. |
| 2026-11-23 | §4.3, §6.3d, §6.3e, §14, D24 — a pipeline finishes, E.3. Every finish of a pipeline's job — the worker's, a cancel's, the sweep's — takes its place off `pendingChildren` in its own transaction and counts a failure in `failedChildren`; the one that reaches zero writes `pipeline.finalize` and its outbox row. `pipeline.finalize` joins `JobType` but not the submit union; it writes the status and summary once. `[llm:slow]` added to the fake. A24 registered; A23 now waits for the pipeline to finish. |
| 2026-11-23 | §6.3e, §7.2, §10.1, §11, §14 — a pipeline starts and fans out, E.2. `POST /pipelines` and `GET /pipelines/:id` built; a pipeline's import ends by reading its file again and writing the batches its products need, through `context.fanOut`, under the import's lease and only while it holds its place. A client key beginning with `pipeline:` is refused. A23 registered, with `RELAY_FAULT_AFTER_FAN_OUT`. Nothing takes one off the counter yet, so a pipeline stays `RUNNING` until E.3. |
| 2026-11-23 | §4.3, §4.9, §6.2, §6.3e — pipelines specified, E.1. `POST /pipelines` writes a `Pipeline` and its import; the import ends by fanning out into `ai.enrich` and `image.process` batches with server-minted keys, in one transaction; each job takes one off `pendingChildren` in the transaction of its first terminal transition, and the one that reaches zero writes `pipeline.finalize`, which sets the status once. `Job` gains `pipelineId` and `pendingInPipeline`. **New migration** `20261123100000_pipeline`. |
| 2026-11-23 | §10.4 — `src/jobs` split into folders by the question each answers: `api/`, `engine/`, `delivery/`, `events/`, and one folder per job type under `handlers/`. Files moved and imports rewritten, nothing else. Imports point one way, and why there is no repository layer, recorded there. |
| 2026-11-20 | §4.3, §5.2, §6.3d, §14 — each job's model usage, D.6, which closes PD. `Job` gains `tokensIn`, `tokensOut` and `estimatedCostUsd`, added to as each reply arrives, by any attempt — the one write exempt from the lease — and never reset. `LlmProvider` declares its `price`. `GET /jobs/:id` shows them as `modelUsage`, the cost a number. A21 checks the cost. §4.3 listed four job types; it lists five. |
| 2026-11-20 | §6.3d, §14 — an unchanged product is skipped, D.5. A product `READY` for the hash of its current text is not sent to the model, and the result counts it as `alreadyReady`; a `FAILED` one is asked again. What the first reply answered is recorded before the corrective request, so a 429 on that request costs only the rest on the next run. A line in the worker's log for every request to the model. A21 automated; its cost check waits for D.6. The assertion harness clears each queue's limiter window as a file starts: one left by an earlier file's AI jobs held A29's worker back for the rest of a minute. |
| 2026-11-20 | §5.2, §6.3d, §12, §14 — a provider's 429, D.4. The handler turns it into `JobRateLimitedError`; the processor pauses the job's queue in Redis for the `Retry-After`, at least a second, and hands the attempt back uncounted, the job at the head of the queue — on the last attempt too. Only a queue with a limiter can be paused; elsewhere the error is an ordinary failure. `queue.rateLimit`, since `worker.rateLimit` is deprecated. Attempts gain the outcome `rate_limited`. A20 automated. |
| 2026-11-19 | §4.5, §6.3d, §8.1, §8.4, §10.1, §11, §12, §14, §16 — `relay-ai`, D.2; D6a decided for `ai.enrich`. A job's queue is chosen by its type when its outbox row is written, and recorded there: the direct path, the relay, the sweep, cancel and the stall log all read the entry from that queue. The worker runs a processor per queue — the logic shared, the options apart — and `relay-ai`'s has a limiter, 20 jobs a minute across every worker, and 2 at once per worker. `relay_queue_depth` gains a `queue` label. The worker loads `.env` before its modules, so a processor option set there — `WORKER_CONCURRENCY` included, which `.env` could not set before — takes effect. A29 registered and automated. |
| 2026-11-19 | §4.7, §6.2, §6.3d, §14 — `ai.enrich` built, D.3. `Product` gains `enrichmentStatus`, `enrichmentInputHash`, `enrichmentError`, `category` — a Postgres enum, so nothing outside the list can be stored — and `tags`, with `CHECK`s that only a `READY` product has an answer. One request per batch; each item of the reply is checked on its own, and the products without a usable answer get one corrective request, then `FAILED` with the reason. Recorded only while the product has the text the model was given. `GET /products` shows each product's `enrichment`. Built before D.2: the queue split needs the job to carry. A19 automated. |
| 2026-11-19 | §6.3d — `ai.enrich` specified, and D.1 built. A batch of up to 20 skus gets a category from a fixed list of 12 and up to 5 tags in one request; the reply is checked item by item, with one corrective request, and what is still wrong fails its product, not the job. A 429 pauses a queue of the job's own; an unchanged product is skipped by the hash of its input; each job records its tokens and cost. `LlmProvider` is the interface, and `FakeLlmProvider` the one implementation: deterministic, and failing on demand when a product's name holds a directive. A real provider is left open. |
| 2026-11-19 | §13.4, D32 — the AWS budget alarm is set: email alerts at $5 a month, on the account that holds the bucket. The last of 8.3, and of phase 8. |
| 2026-11-18 | §6.3c, §10.1, §13.4, §15.2 — replaced image folders, 8.8. `ImageFolderSweeper` lists `products/` every 6 hours in each worker and deletes a folder only when it is neither the product's current URL's nor the one its image was made from, and nothing in it has been written for a day; a product that no longer exists keeps none. Rows are read after the listing, a folder split across listing pages is judged whole, and a bulk delete's per-key refusals are thrown. The window left open — a URL switched back and re-rendered within one S3 request — is named. |
| 2026-11-18 | §7.7, §12.1, §14, §15.2 — logs joined by `correlationId`, 8.7. Every line about a job carries it as a field in both processes: the API binds the request id under that name to each line it writes while handling the request, and the worker runs each job, its stall, its abandonment and the sweep's finishing of it in a log context naming the `correlationId` and `jobId`, adding `jobType` and `attempt` once claimed — whichever class writes the line. A re-drive's runs are logged under the re-drive's id. A succeeded attempt now logs that it succeeded. `status` dropped from §12.1's fields. A28 registered and automated. |
| 2026-11-18 | §4.3, §15.2 — the dead-letter metric now reads its partial index. As a Prisma `groupBy` it never had: Prisma sends the status as a parameter cast at run time, which the planner cannot match to the index's `WHERE`, so every scrape read every job. The count is raw SQL with the status written in, and an integration test checks its plan. §15.2 had claimed the index was verified in use; corrected. |
| 2026-11-18 | §4.3, §6.2, D11, D14 — dead-letter inspection, 8.6. `GET /jobs/dead-letters` lists the caller's dead letters by the bulk re-drive's own filter and in its order, a cursor page at a time, so a batch can be read before it is re-driven; no filter is required. The bulk re-drive breaks ties by `id`, so jobs that died in the same millisecond are taken in the order the list shows them. `Job.finishedAt` narrowed to milliseconds, as `createdAt` was: at microseconds the next page would start before the job the last one ended on. A job has a `finishedAt` exactly when it is finished (a `CHECK`), and `(userId, status, finishedAt, id)` makes a page or a re-drive batch an index range: 0.06 ms against 10 ms over 20 000 dead letters. A partial index was measured and never chosen, because Prisma sends the status as a cast parameter. |
| 2026-11-16 | §4.8, §6.2, §6.3, §6.3a, §6.3c, §13.4, §15.2, D32 — per-account caps, the second half of 8.3. An account can have 3 `import.csv` and 50 `image.process` jobs queued or running, checked at submit and at both re-drives, and start 20 uploads a day, now recorded in `UploadSlip`; over any of them is `429`, without `Retry-After`. Each count and its write run under a per-account advisory lock. The `uploads/` lifecycle stays 7 days, and a budget alarm on the AWS account is a setup step. |
| 2026-11-13 | §10.2, §11, §12.3, §13.2, §15.2, D16 — `trust proxy` and rate limits: 8.4 and the first half of 8.3. A global limiter gives every route a baseline of 300 a minute per caller; login, registration and refresh are limited further per address, and submit, both re-drives and `POST /uploads` per account. A `429` carries a `Retry-After` a browser can read. `TRUST_PROXY` names the proxy; unset, `X-Forwarded-For` is ignored, and `true` is refused. **D16 decided:** a replay counts. Request metrics by route and status, where a request no controller took is `unmatched` — which needed Nest's middleware route, `{/*splat}`, told apart from a controller's. §10.2 listed a `RolesGuard` that is not registered and a `LoggingInterceptor` that does not exist; it lists the registrations there are. |
| 2026-11-12 | §4.3, §11, §12.3, §13.2, §14, §15.2 — metrics from both processes, each on its own `METRICS_PORT` and labelled by `role`: the worker times every attempt by type and outcome, the API reads the backlog — the outbox and each queue state — and the dead letters by type when scraped. A source that cannot be read drops its series instead of failing the scrape. A partial index serves the dead-letter count. A27 registered and automated. |
| 2026-11-12 | §10.2, §11, §13.2, §15, §15.2 — phase 8's detail begun, and the HTTP edge built: one `configureApp()` for `main.ts` and the in-process tests, applying the request id, helmet, CORS from `CORS_ORIGINS` — over HTTP and, through an adapter, the socket, whose decorator had reflected any origin — and a 64 KB JSON-only parser. Two defects the new tests found: every body over the limit answered `500` and logged an unhandled exception, because Nest converts only invalid JSON and the filter took the parser's other errors for crashes; and a request the parser refused answered with `requestId: "undefined"`, because the parser runs before pino-http assigns one. `@nestjs/throttler` re-verified for Nest 12; `prom-client` is now `@prometheus-io/client`. |
| 2026-11-11 | §14, §15.1 — A13 automated. Its criterion moved from peak RSS to live memory: RSS counted garbage V8 had not yet collected and swung between +45 and +82 MB on identical runs, failing the band named for it. Live memory after a forced collection, with a full-size warm-up, reads +2–3 MB for 18 000 more rows against a band of 18 MB, and +62 MB for a worker that buffers the file. |
| 2026-11-11 | Header, §2, §3, §4.3, §6, §6.2, §7.5, §8.2, §10.1, §11, §13.2, §13.4, §15, §15.1, §16, D6b, D15, D32 — an alignment pass. `Job.error` is `{ code, reason?, message, attempt? }` with `ATTEMPT_FAILED` while a retry is coming; nothing ever wrote `retryable`. `startedAt` is the latest claim. Routes have no `/api/v1` prefix. The queue options and backoff are the ones `jobOptions()` builds. §3, §10.1 and §13.2 gain S3, the upload and product modules, the sweeper and PB–PC's packages; §2 lists the real job types and D15 is closed by them. The Argon2id settings are documented as OWASP's minimum, not test-speed values. A bulk re-drive always resumes, and an import whose upload expired dies again. The bucket needs a CORS rule once a browser uploads (M11.8). **D32 decided:** caps on the work an account can put on S3 are planned now and built in phase 8 (M8.3). |
| 2026-11-11 | §13.4, §14, §15.1 — CI hands the AWS keys only to the two test steps that reach S3, not to every step: `npm ci` runs every dependency's install script. §13.4 had said CI reads the region from secrets; `ci.yml` sets it. A12b's flush case reports itself inconclusive when the job ran longer than one progress window, where it had passed without proving the flush. Integration specs share their setup (`test/support/db.ts`, `test/support/http.ts`); copies had drifted, and only some validated their env or deleted their users. |
| 2026-11-11 | D25 — the worker keeps reclaiming a progress value it cannot read until a write lands. It stopped once the first write was sent, so a database error on that one write froze the column for the rest of the attempt. |
| 2026-11-11 | §6.3c, §13.4, D29, D31 — on an `image.process` job's last attempt, an image that might pass later is recorded `FAILED` (`Gave up after N attempts: <reason>`) and the job succeeds: it had been left `PENDING` with nothing to ever finish it once the job dead-lettered. The processor decides "last attempt" once and hands it to the handler as `context.lastAttempt`. The tests that make product images now delete them: `products/` never expires, and D29 had said the dev bucket expires everything. A replaced URL's old files are still kept; deleting them when the new image is recorded can delete a live image, so an age-guarded sweep is planned (M8.8). |
| 2026-11-10 | §4.7, §7.7, §7.9 — a job's `error.message` holds only words written for its owner: an `AppError`'s message as it is, anything else as an internal error with the correlation id, its text in the worker's log. Prisma's and S3's messages had reached clients, and S3's AccessDenied names the IAM principal. `RetryableJobError` keeps a retry's own message where it was written for the owner — an image batch's "N of M images could not be downloaded". A host name that does not exist gets the same answer as one that resolves privately, so `image.error` no longer tells which internal names exist. The product upsert writes in `sku` order: two imports into one store had deadlocked on each other. |
| 2026-11-10 | §7.6 — the sweep also finishes a `QUEUED` job the queue has stopped delivering. A job whose every delivery failed before the claim, with Postgres unreachable, was left `QUEUED` for ever: `abandon()` refuses a row no attempt claimed, and the sweep read `RUNNING` rows only. Such a row is now dead-lettered `DELIVERY_ABANDONED` once its outbox row is published and its entry is gone or long finished, under a write pinned to the delivery the sweep read, so a job re-driven in between is never finished. The sweep pages by `id > last`: Prisma's cursor skipped the row after any page whose last row the sweep had just finished. §7.6 said the write was pinned to `startedAt`; it is the lease. |
| 2026-11-10 | §4.3, §5.2, §6.2, §14 — a charge whose money moved can no longer end `CANCELLED`. The two cancels that run no handler checked only `cancelRequested`, so a cancel after the charge, followed by a redelivery or a retry, finished the job `CANCELLED` beside its ledger row. The charge now commits through `context.commitEffect`, under the lease, marking `Job.effectCommitted` in the same transaction; both cancels refuse a marked job, and a `CHECK` refuses the combination. `succeed` and `deadLetter` accept only `RUNNING`: a stale worker could finish a job re-driven since. §5.2's table rewritten from the code, with every worker write under the lease. A3d automated. |
| 2026-11-10 | §5.2, §7.6a, §14 — `SIGTERM` no longer breaks running jobs. The worker drained in `@nestjs/bullmq`'s `onApplicationShutdown`, after every `onModuleDestroy` had closed S3 and Redis, so every deploy cost a running import or image batch an attempt. It now drains first, tells handlers to stop at their next safe point, and hands the job back to the queue with its attempt given back. A5e automated. |
| 2026-11-10 | §6.3b — an import row is capped at 1 000 fields as well as 64 KB of content. The content cap alone counted no empty field, so a line of bare commas grew one record without bound and could take the worker's memory with it. A cap per physical line was rejected: quoted line breaks split one row into short lines, and a file ending lines in `\r` alone has no `\n`. |
| 2026-11-10 | §6.3b, §6.4, D14 — text bound for Postgres refuses U+0000 at the edge: a NUL in an import cell is one bad row with its reason instead of a batch failing on every attempt, and a NUL in a payload is a `400` instead of a `500` at the insert. A cursor's length limit is derived from its position's longest values, so a sku of control characters no longer yields a `nextCursor` the list refuses. One `SKU_MAX_LENGTH`; a header column named after an `Object` property is skipped rather than failing the file. |
| 2026-11-09 | §7.6, §14, §16 — D10 **decided** from measurements: a full libuv threadpool delays DNS lookups by about 130 ms, not BullMQ's lock renewal, which stayed at 3–5 ms, because a renewal is a socket command the pool never serves. The reasoning that moved D10 into Phase C said otherwise and is corrected. Concurrency stays 5 with renders in-process. A18 automated with a probe loaded into the real worker, and shown to fail on a 40 s freeze. |
| 2026-11-09 | §6.3c, §7.9, §14, D31 — an image that can never be made marks its product `FAILED` with the reason and the batch goes on; one that might pass later is passed over and retried after the rest. A17 restated to match — `attempts = 1` at `SUCCEEDED`, not at `DEAD_LETTERED` — and automated against the real guard and real S3. The guard's refusal no longer names the address a host resolved to, since the message now reaches the seller. |
| 2026-11-09 | §4.7, §6.2, §6.3, §6.3c, §13.4 — `image.process`: a batch of up to 50 skus made into three WebP sizes under the source URL's hash, recorded `READY` only while that URL is still the product's. `Product` gains `imageStatus`, `imageSourceUrl` and `imageError`; `GET /products` shows each product's `image` with links signed per read. The bucket's lifecycle rules are scoped by prefix so product images do not expire. |
| 2026-11-09 | §7.9 — requests to a user's URL go through a guard: public unicast addresses only, checked inside the connection's own lookup and again on every redirect, ports 80 and 443, a whole-download timeout and a counted byte cap. A16 automated, in the integration tier: the guard needs no process to attack. |
| 2026-11-09 | §4.3, §6.2, D14 — **decided**: `/jobs` and the new `/products` page with an opaque keyset cursor; `offset` and `total` removed from `/jobs`. `Job.createdAt` narrowed to milliseconds so a cursor survives a JS `Date`, and the job list's indexes gain `id`. Measured: 6.3 ms by offset against 0.019 ms by cursor on the last page of 20 000 products. |
| 2026-11-06 | §4.3, §6.2, §6.3b — the error report: every bad row to `reports/<userId>/<jobId>.csv` from a second read of the file, and `GET /jobs/:id/error-report` signing a link on each call. A file whose first 100 rows are mostly bad fails before anything is written, as `error.reason: 'IMPORT_MOSTLY_INVALID'` — `reason` added beside the engine's `code`. |
| 2026-11-05 | §4.3, §6.2, §6.3b, D26 — `Job.checkpoint` added, written in the batch's own transaction under the lease; a handler commits through `JobContext.commit()` and reads `JobContext.checkpoint`. `import.csv` resumes after its last committed batch, refusing a file whose `ETag` changed. `POST /jobs/:id/retry?from=start` restarts instead. A14 automated. |
| 2026-11-05 | §6.2, §6.3, §6.3b — the `import.csv` job: a streamed file, 500 rows per statement, bad rows counted by line and never fatal, a bad file terminal, the batch the cancellation boundary. `422 UPLOAD_NOT_FOUND` at submit; the worker re-checks the key's owner. Handlers now see the job's `userId`. A15 automated. |
| 2026-11-04 | §4.7, D30 — `Product` added: `UNIQUE (userId, sku)`, money in whole cents with an ISO 4217 currency, CHECKs as the floor under row validation; one `INSERT … ON CONFLICT` per batch. **Decided**: the newer file wins, an import never deletes. |
| 2026-11-04 | §6.2 — `GET /auth/me` removed: it was listed from the start and never built. Login already returns the user, and nothing has needed the route since. |
| 2026-11-04 | §6.2, §6.3a, §11, §13.2, §13.4, D29 — **decided**: object storage is real AWS S3 in every environment, a bucket and a bucket-only IAM user each, and uploads are presigned POSTs so S3 enforces the size. `POST /uploads` added. MinIO, which the plan named, is archived. |
| 2026-11-04 | §4.3, §5.2, D7, D25, §14 — the ownership token is `lease`, a counter every claim increments and nothing resets; `attempts` is only the retry budget. The token was `attempts`, which a re-drive resets, so it repeated across a job's lives. A3c registered. |
| 2026-11-04 | §4.5 — the relay publishes row by row and skips one it cannot publish, retrying it every tick. It stopped at the first failure, and since every tick starts from the oldest unpublished row, a row that always failed would have blocked the outbox for good. Failures are logged once per tick, not once per row. |
| 2026-11-04 | §9.2, D25 — the progress throttle keeps one write in flight and opens its window when that write settles. It opened the window on *send*, so a database slower than 500 ms had a write queued behind it every window, replayed in a burst on recovery, with `flush()` waiting for all of it. |
| 2026-11-04 | §7.6, D7, §11, §14 — a sweep in every worker finishes a `RUNNING` job whose queue entry is gone or long finished: the backstop for the `failed` event, the one at-most-once step. A5d registered; `RELAY_SWEEP_INTERVAL_MS` and `RELAY_FAULT_SKIP_ABANDON` added, and `RELAY_FAULT_AFTER_COMMIT` listed. |
| 2026-11-03 | §4.3, §6.2, §6.3, D28 — **decided**: a reused `Idempotency-Key` with a different body is `422 IDEMPOTENCY_KEY_REUSED`, checked against a stored SHA-256 of the canonical body; `requestHash` added to `Job` and kept out of responses. §16's D14–D16 rows moved back into the deferred table they had drifted out of. |
| 2026-11-03 | D6b, D7, D8 marked decided, as the code already had them. Corrected to match the code: §7.4 (the BullMQ id is per outbox row), §9.3 (events can arrive out of order; keep the newer `updatedAt`), D11 and §6.2 (a looping bulk re-drive needs `deadLetteredTo`), D25 (`<=`, not `<`; one write per window), A12b (the fast case takes about 200 ms, not one), §4.5 (`Outbox.attempts` counts the relay's publishes only). |
| 2026-09-01 | v0.1 — initial specification. D1, D4, D5 resolved; D6a, D6b, D7, D8 deferred with triggers (§16). |
