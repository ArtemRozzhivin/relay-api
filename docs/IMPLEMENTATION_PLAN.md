# Relay — Implementation Plan

Companion to [TECH_SPEC.md](./TECH_SPEC.md). The spec defines _what_ the system does and _why_;
this defines the order of work.

Eleven milestones, M1–M11, matching the spec's phases 1–11. All are in scope for v1. Each ends
in a runnable, demonstrable state.

---

## Progress

- [x] **M1** · Service skeleton
- [x] **M2** · Authentication
- [x] **M3** · Cross-cutting concerns
- [x] **M4** · Jobs API
- [x] **M5** · Queue and worker
- [x] **M6** · Reliability
- [x] **M7** · Realtime
- [x] **M8** · Observability and hardening
- [x] **M9** · Test harness and CI
- [x] **M10** · Load testing
- [x] **M11** · Deployment

### Product phases — the real-job proposal (2026-10-24)

- [x] **PA** · Handler registry, progress, cancellation
- [x] **PB** · Object storage, `Product` domain, `import.csv`
- [x] **PC** · `image.process`
- [x] **PD** · `ai.enrich`
- [x] **PE** · Pipeline fan-out
- [x] **PF** · API keys and public docs
- [x] **PJ** · A real model for `ai.enrich`
- [x] **PH** · Presentation — README, diagram, demo
- [x] **PI** · Billing
- [ ] **PK** · Richer enrichment — attributes, an SEO title and meta, a description when missing

- **PG** · Dashboard — owner's track, not planned here

M1–M11 are the engine; PA–PI are the product built on it. They are lettered, not numbered,
because **they do not run in numeric order**:

```
M7 ✓ → M9 ✓ → PA ✓ → PB ✓ → PC ✓ → M8 ✓ → PD ✓ → PE ✓ → PF ✓ → PJ ✓ → M10 ✓ → M11 ✓ → PH ✓ → PI ✓ → PK ✓
```

M9 comes before PA because PA–PE add roughly twenty acceptance criteria and the suite already
takes ~15 minutes of booting processes by hand. M8 lands before PD because rate limiting and cost
tracking are the first things you cannot tune without metrics.

A milestone is complete when every task **and** every _Done when_ item under it is checked.

---

## Testing policy

**Tests are written with the code they cover, in every milestone.** They are not deferred to M9
and are not itemised per task below — the expectation is standing:

| Scope                                                         | Written when                              | Runner                                        |
| ------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------- |
| Unit — services, guards, pipes, filters, pure helpers         | Alongside the unit                        | Vitest, providers swapped in the DI container |
| Integration — repositories, transactions, guarded transitions | Alongside the query                       | Vitest against a real Postgres                |
| e2e — HTTP contract, auth flows, the job lifecycle            | When the endpoint lands                   | `@nestjs/testing` + Supertest                 |
| Reliability assertions **A1–A10** (spec §14)                  | In the milestone that makes each provable | See the phase column in §14                   |

A milestone is not done until its tests pass. **M9 does not introduce testing** — it builds the
shared harness, the fixtures, and CI, and consolidates the reliability assertions into an
automated suite that until then were run by hand.

---

# M1 · Service skeleton

**Goal:** a Nest application that starts, refuses to start on invalid configuration, and can
reach Postgres and Redis.
**Spec:** §3, §11, §13

### Tasks

- [x] **1.1 · Repository setup** — `.nvmrc` (Node 24), `.gitignore`, `.env.example`, `git init`.
  ```
  _Local Node matches the Docker image, so native modules behave identically in both._
  ```
- [x] **1.2 ·** `docker-compose.yml` — postgres 17 + redis 7, healthchecks, named volumes.
  ```
  `pg_isready`_, not a port check: the port opens before the server accepts queries._
  ```
- [x] **1.3 · Scaffold Nest 12** — ESM (`"type": "module"`), tsconfig, npm scripts.
  ```
  _The CLI now emits ESM by default (_`nodenext`_,_ `.js` _import extensions) — no conversion needed.
  Vitest and oxlint are the generated defaults;_ `@nestjs/mau` _removed, as M11 deploys by hand._
  ```
- [x] **1.4 ·** `ConfigModule` **+ Zod env schema**, validated at boot.
  ```
  _Invalid configuration fails startup, not a request in production. Nest 12 accepts Zod
  directly as a Standard Schema validator — no Joi, one definition of the contract._
  ```
- [x] **1.5 · Prisma** — `prisma-client` generator with `output`, `PrismaService`, driver adapter.
  ```
  _Single injectable client;_ `prisma-client-js` _is deprecated._
  ```
- [x] **1.6 ·** `RedisModule` exporting an ioredis client.
  ```
  _One connection, injected where needed._
  ```
- [x] **1.7 ·** `/health` **+** `/ready` — Terminus + a custom Redis indicator.
  ```
  _Terminus ships no first-party Redis indicator._
  ```

### Done when

- [x] `docker compose up -d` brings postgres and redis to `healthy`
- [x] `npm run start:dev` boots the API
- [x] Removing a required env var crashes at startup with a readable message
- [x] `GET /ready` returns 200, and 503 when the Postgres container is stopped

---

# M2 · Authentication

**Goal:** register, login, refresh, logout, expressed as Nest guards.
**Spec:** §4.1–4.2, §6.2

### Tasks

- [x] **2.1 ·** `User` **+** `RefreshToken` **models**, first migration.
  ```
  `ON DELETE CASCADE` _is a schema-level policy decision._
  ```
- [x] **2.2 · Register + login**, argon2id hashing.
  ```
  _Memory-hard hashing defeats GPU parallelism._
  ```
- [x] **2.3 ·** `JwtAuthGuard` via `APP_GUARD`, `@Public()` to opt out.
  ```
  _Token-form registration goes through DI;_ `new Guard()` _cannot inject._
  ```
- [x] **2.4 · Refresh-token rotation + logout.**
  ```
  _Access tokens cannot be revoked; refresh tokens can, because they are stored._
  ```
- [x] **2.5 ·** `RolesGuard` **+** `@Roles()`**.**
  ```
  _Coarse-grained RBAC at the guard layer._
  ```

**Design note:** guards run before pipes in the request lifecycle, so a guard cannot read a
validated body. Ownership checks requiring a DB read belong in the service layer.

### Done when

- [x] The full register → login → refresh → logout flow works over curl
- [x] A protected route returns 401 without a token
- [x] A replayed refresh token is rejected

---

# M3 · Cross-cutting concerns

**Goal:** uniform response shape, uniform error mapping, traceable logs.
**Spec:** §6.1, §6.4, §10.2, §12.1

### Tasks

- [x] **3.1 · Global** `StandardSchemaValidationPipe` + Zod schemas, `.strict()` throughout.
  ```
  `.strict()` _is mass-assignment protection at the edge._
  ```
- [x] **3.2 · Domain error classes +** `DomainExceptionFilter` → the envelope.
  ```
  _Operational errors surface their message; unexpected ones never leak internals._
  ```
- [x] **3.3 ·** `ResponseEnvelopeInterceptor`**.**
  ```
  _Interceptors wrap both sides of the handler._
  ```
- [x] **3.4 ·** `nestjs-pino`, request id, `X-Request-Id` header.
  ```
  _Structured JSON is queryable by field; a correlation id makes one request traceable._
  ```

### Done when

- [x] Every success and every error share one envelope shape
- [x] Every log line carries the same `requestId` as its response header

---

# M4 · Jobs API

**Goal:** submit, read, and list jobs. The handler completes work inline; no queue yet.
**Spec:** §4.3, §5, §6.3

### Tasks

- [x] **4.1 ·** `Job` **model**, enums, indexes; raw-SQL migration for the `CHECK` constraints.
  ```
  _Prisma's schema language cannot express CHECK — use the_ `--create-only` _flow._
  ```
- [x] **4.2 ·** `UNIQUE (userId, idempotencyKey)`**.**
  ```
  _The index is the guarantee; application code is only the coordinator._
  ```
- [x] **4.3 ·** `POST /jobs` — insert, catch `P2002`, return the existing job with `replayed: true`.
  ```
  _SELECT-then-INSERT races; the insert is the check._
  ```
- [x] **4.4 · The guarded-transition helper** (`updateMany` + row count).
  ```
  _The affected row count is the source of truth, never a previously read value._
  ```
- [x] **4.5 ·** `GET /jobs/:id`**,** `GET /jobs`, 404-before-403 on ownership.
  ```
  _The API does not reveal a resource exists to a caller with no right to it._
  ```

**Design note:** `202`, not `201` — the work is accepted, not done. A replay returns `202` with
the same job id rather than `409`, so retry logic stays out of the client.

### Done when

- [x] Submitting twice with the same `Idempotency-Key` returns the same job id
- [x] Another user's job id returns 404

---

# M5 · Queue and worker

**Goal:** work leaves the request lifecycle. Two processes, one queue.
**Spec:** §3, §8, §10.1 · _Largest structural change in the project._

### Tasks

- [x] **5.1 ·** `BullModule.forRoot` **+** `registerQueue` in `JobsModule` — producer only.
  ```
  _Producer and consumer registration are the same call; the distinction is deliberate._
  ```
- [x] **5.2 ·** `worker.ts` — second bootstrap via `createApplicationContext()`.
  ```
  _A Nest context with no HTTP server; two disjoint root modules._
  ```
- [x] **5.3 ·** `JobsProcessor extends WorkerHost`**.**
  ```
  _The_ `@nestjs/bullmq` _v12 shape; the legacy_ `@Process()` _API does not apply._
  ```
- [x] **5.4 · Handler registry** — `MOCK` (awaited sleep) and `CHARGE`.
  ```
  _A CPU-blocking processor fails to renew its lock and stalls itself._
  ```
- [x] **5.5 · Worker-side transitions** `QUEUED → RUNNING → SUCCEEDED`.
  ```
  _Only the worker moves a job past_ `QUEUED`_._
  ```
- [x] **5.6 · Compose** — two services, same image, different commands, `restart: unless-stopped`.
  Done in M11: `deploy/compose.yml` runs `api` and `worker` from one image, `node dist/main.js` and
  `node dist/worker.js`, each `restart: unless-stopped`.
  ```
  _The worker's crash policy is a deployment decision, not an application one._
  ```

**Verification:** submit a job and watch a separate worker process consume it. Stop the API
entirely — the worker continues draining the queue, confirming the process boundary.

### Done when

- [x] **A2 passes** — N jobs submitted, N terminal, none stuck
- [x] The worker keeps draining with the API stopped
- [x] `AppModule` provably does not import `ProcessingModule`

---

# M6 · Reliability

**Goal:** the §1 invariant holds under induced failure.
**Spec:** §7, §4.4, §4.5 · _Carries the system's core risk._

Each step is motivated by the failure of the one before it.

### Tasks

- [x] **6.1 · Write A3 and confirm it fails** — submit jobs, `SIGKILL` the worker mid-charge, count ledger rows.
  ```
  _Establishes the baseline defect the effect guard must eliminate._
  ```
- [x] **6.2 ·** `SideEffect` **table** + `effectKey = ${jobId}:${kind}`.
  ```
  _Deterministic derivation — never a clock, a random source, or an attempt number._
  ```
- [x] **6.3 ·** `CHARGE` **writes the ledger row** in the same transaction as the status.
  ```
  _The effect guard. A3 now passes._
  ```
- [x] **6.4 · Retries** — attempts, exponential backoff with full jitter.
  ```
  _Without jitter a batch that fails together retries in lockstep at every doubling._
  ```
- [x] **6.5 · Error taxonomy** — plain `Error` vs `UnrecoverableError`.
  ```
  _A terminal error should not consume the full retry budget._
  ```
- [x] **6.6 ·** `DEAD_LETTERED` **+** `POST /jobs/:id/retry` → resolve **D6b**.
  ```
  _Anything that must survive a Redis flush is a Postgres row._
  ```
- [x] **6.7 · Induce a stalled worker**, observe the stuck `RUNNING` row → resolve **D7**.
  ```
  _The claim guard is decided against observed behaviour, not assumption._
  ```
- [x] **6.8 · Write A6** to demonstrate the commit-then-enqueue gap.
  ```
  _A test written to fail documents an accepted risk precisely._
  ```
- [x] **6.9 ·** `Outbox` **+** `@nestjs/schedule` **relay tick** → A6 passes.
  ```
  _The transactional outbox closes the dual-write hole._
  ```
- [x] **6.10 · A sweep for the abandonment the `failed` event loses** → A5d passes.
  ```
  _Found walking A5b: the event is heard once, so a worker killed at that moment stranded the
  row in RUNNING for ever. The sweep asks the queue, not a clock._
  ```
- [x] **6.11 · Split the ownership token from the retry budget** (`lease`) → A3c passes.
  ```
  _Found walking A3b: a re-drive resets `attempts`, so a token built on it repeats across a
  job's lives. Two counters, two jobs._
  ```

### Done when

- [x] **A1, A3, A4, A5, A6 all pass**
- [x] Killing the worker at any point during a run leaves ledger rows equal to job count

---

# M7 · Realtime

**Goal:** clients observe job status live.
**Spec:** §9

### Tasks

- [x] **7.1 ·** `EventsGateway` — auth on connect, room `user:<userId>` from the verified token.
  ```
  _A socket cannot carry an auth header per frame; the room is assigned server-side._
  ```
- [x] **7.2 · Resolve D8** — Redis pub/sub bridge from worker to API.
  ```
  _Transitions occur in the worker; sockets live in the API._
  ```
- [x] **7.3 ·** `job.updated` **emitted after commit**, never inside the transaction.
  ```
  _Emitting pre-commit can broadcast a state the DB rolls back._
  ```
- [x] **7.4 · A socket client script** that asserts A7: connect, submit, drop the socket
  mid-processing, reconnect, reconcile against `GET /jobs/:id`.
  ```
  _No UI. A7 needs a client that can be scripted and run in CI, not one that needs a human
  with a browser; the dashboard is built separately and is not this assertion's vehicle._
  ```

### Done when

- [x] **A7 passes** — a client disconnected mid-processing reconciles to the correct terminal
  state via `GET /jobs/:id` on reconnect

---

# M8 · Observability and hardening

**Goal:** the system is measurable and safe to expose.
**Spec:** §12, §15

### Tasks

- [x] **8.0 · A config-driven socket.io adapter** — the gateway's CORS is `{ origin: true }`,
  which reflects any origin. Tighten it to `CORS_ORIGINS` once a browser client exists.

  ```
  _Harmless while the only client is a scripted one; wrong the moment a dashboard is served from
  another origin._
  ```

- [x] **8.1 · Prometheus** `/metrics` — queue depth, job duration histogram, failure rate, dead-letter count.
  ```
  _Logs say what happened; metrics say how much and how often._
  ```
- [x] **8.2 · Metrics from both processes**, labelled by role.
  ```
  _Worker throughput is invisible from the API's registry._
  ```
- [x] **8.3 · Rate limiting and per-account caps** on the abuse-prone surface → resolve **D16**,
  build **D32**. The rate limits landed with 8.4, and D16 is decided — a replay counts. The caps
  are built, and the budget alarm is set.
  - [x] Rate limits on auth, submit and `POST /uploads` — and on both re-drives, with a baseline
    on every other route.
  - [x] Per-account caps on upload slips (20 a day), and on unfinished `import.csv` (3) and
    `image.process` (50) jobs, at submit and at both re-drives.
  - [x] Weigh a 1-day `uploads/` lifecycle against how long a dead import can then be re-driven —
    weighed, and kept at 7 days (D32).
  - [x] An AWS Budgets alarm on the account that holds the bucket — set up in the console, as
    §13.4 step 4 describes: email alerts at $5 a month.
  ```
  _Registration is public and a 50 MB slip is signed locally, and one upload can be submitted
  under any number of keys — each job downloading the whole file again. A request rate does not
  bound the bytes an account can hold. Re-verify_ `@nestjs/throttler`_'s Nest 12 support at
  this point rather than assuming it._
  ```
- [x] **8.4 ·** `trust proxy` configured before rate limiting is believed.
  ```
  _Behind a proxy every client shares one IP unless the forwarded header is trusted._
  ```
- [x] **8.5 · helmet, CORS allowlist, body-size limits.**
  ```
  _Cheap defence in depth;_ `*` _CORS is a dev convenience only._
  ```
- [x] **8.6 · Dead-letter inspection and bulk re-drive** → resolve **D11**. The re-drive half
  landed in A.7; what remains is inspection — listing dead letters by error code and window, so
  an operator can see a batch before acting on it, beyond `dryRun`'s count.
  - [x] `GET /jobs/dead-letters`: the bulk re-drive's filter and order, paged by
    `(finishedAt, id)`; the re-drive breaks ties by `id` to match, and `Job.finishedAt` holds
    milliseconds so the cursor carries it exactly. A job has a `finishedAt` exactly when it is
    finished, and an index serves both queries.
  ```
  _A dead letter nobody can act on is just a slow data leak._
  ```
- [x] **8.7 · Verify** `correlationId` **joins API and worker logs** end to end.
  - [x] Every line about a job carries `correlationId` as a field in both processes, whichever
    class writes it. The worker's lines name `jobId` too, and `jobType` and `attempt` once the
    attempt has claimed the job. A re-drive's runs are under the re-drive's id, joined to the
    submit's by `jobId`. A28 reads both processes' JSON logs.
  ```
  _A correlation id that stops at the process boundary is decorative._
  ```
- [x] **8.8 · Delete the files of a product's replaced image** — a sweep over
  `products/<userId>/<productId>/` that deletes a hash folder only when it is not the hash of the
  product's current `imageSourceUrl` **and** none of its files was written in the last day (§6.3c).
  - [x] `ImageFolderSweeper`, every 6 hours in each worker. It keeps the current `imageUrl`'s
    folder too, since a URL switched back is re-rendered into its old folder; reads the rows after
    the listing; and judges a folder split across listing pages whole.
  ```
  _Deleting the old folder when the new image is recorded races a URL switched back while a slow
  job finishes: its late delete takes the files the row points at again. A re-render rewrites the
  folder, so its age says no job is using it._
  ```

### Done when

- [x] A scrapeable `/metrics` exists on both processes — each on its own `METRICS_PORT`
- [x] Queue depth visibly rises and drains under load — A27: 20 jobs with no worker, then one
- [x] One job's full story is retrievable from logs by `correlationId` alone — A28: the submit
  and every attempt under the submit's id; a re-drive's runs under the re-drive's id, joined by
  `jobId`

---

# M9 · Test harness and CI

**Goal:** everything written ad hoc so far becomes an automated, repeatable suite.
**Spec:** §14, §15 · _Introduces no new tests — see the testing policy above._

### Tasks

- [x] **9.1 · Vitest config**, shared test module builder, DI-swap conventions.
  ```
  `Test.createTestingModule().overrideProvider()` _is the payoff of DI._
  ```
- [x] **9.2 · e2e harness** — boot the real app, real Postgres and Redis, Supertest.
  ```
  _Mocked infrastructure cannot exercise a transaction or a queue._
  ```
- [x] **9.3 · Deterministic fixtures** + isolated DB state per test.
  ```
  _A shared dirty database makes failures unreproducible._
  ```
- [x] **9.4 · Automate A1–A7** — including process kill/restart — as suite cases.
  ```
  _Manual reliability checks decay the moment they stop being run._
  ```
- [x] **9.5 · GitHub Actions** — Postgres + Redis service containers, `migrate deploy`, lint → typecheck → test.
  ```
  _An unbiased "does it work from scratch" gate on every push._
  ```
- [x] **9.6 · Coverage reporting — reported, not gated.** Reframed while implementing: the
  reliability paths run in child processes, where V8 coverage cannot see them, so a percentage
  threshold could only be met by unit tests that mock Prisma and BullMQ. The gate for reliability
  is the named assertions of §14; coverage runs with `all: true` so untested files read as 0%
  rather than vanishing from the average. See TECH_SPEC §15.1.
  ```
  _Not all uncovered lines cost the same — and a number that can be reached by mocking the thing
  under test is worse than no number._
  ```

### Done when

- [x] `npm run test:all` reproduces every reliability assertion without manual steps — the three
  scripts chain in one command. Counts are not recorded here: every phase adds tests, so a number
  in this line is stale by the next commit.
- [x] CI is green from a clean checkout — on GitHub's runners for PR #3 and PR #4, the second
  with the AWS keys scoped to the two steps that reach S3
- [x] A deliberately reintroduced double-charge bug fails CI — verified by re-scoping the ledger
  key to the attempt number: A3 failed with 12 ledger rows for 6 jobs, and the source was restored
  by the harness script's trap

---

# M10 · Load testing

**Goal:** the invariant survives contention, and the ceiling is a number rather than a belief.
**Spec:** §14 (A9), §15

### Tasks

- [x] **10.1 · Fix numeric targets first** — p95 submit latency, throughput, max queue depth, drain time.
  Written in §15.3 with the box they hold on and the four scenarios they are measured in.
  ```
  _A target chosen after seeing the result is not a target._
  ```
- [x] **10.2a · The box** (§15.3) — the API, two workers and Redis on two pinned cores and 4 GB,
  Postgres apart, from 11.1's Dockerfile, built here so what is measured is what ships; 100
  accounts seeded with API keys.
- [x] **10.2b · k6 scenarios** — sustained submit, burst, and a mixed job-type profile, on the box.
  `load/run.sh <scenario>` runs one on a fresh box; k6 and `load/collect.mjs` check the targets.
  Tried at reduced load only.
  ```
  _Different shapes expose different bottlenecks._
  ```
- [x] **10.3 · Run A9** — kill a worker mid-run under sustained load; A2 and A3 must still hold.
  Held at full size: 30 001 jobs all ended, 6 000 side effects for 6 000 charges, 3 jobs retried.
  The four runs and every target's measurement are in §15.3's results.
  ```
  _Correctness claims are unproven until they are contended._
  ```
- [x] **10.4 · Scale to ≥2 worker instances**; confirm no job is processed twice. Two workers in
  every run: across 62 402 jobs none was claimed twice, the kill's 3 retries aside.
  ```
  _Single-worker runs cannot detect a broken claim guard._
  ```
- [x] **10.5a · Observe connection-pool behaviour: the tooling.** Each process reports its pool,
  sized by `DATABASE_POOL_MAX`; k6 samples them; `load/ceiling.sh` steps the rate up. The full runs
  left the box mostly idle at 50 a second, so the ceiling is the rate at which a target breaks;
  the method is in §15.3, written before its runs.
- [x] **10.5b · The ceiling and queue backpressure** — both sweeps of §15.3's _The ceiling_, and
  where the excess goes past it. 100 a second as built, the workers' slots the limit; 300 with 20
  slots a worker, the API's one process the limit. Past it the excess waits in the queue or slows
  the submit, and nothing is lost; D34, refusing work on a deep backlog, is deferred.
  ```
  _Pool exhaustion is the usual first ceiling._
  ```
- [x] **10.6a · Resolve D6a** (queue split) from measurements. Measured: `CHARGE` waited p95 92.9 s
  behind slow `MOCK` jobs, over the 5 s trigger. Not split, by the owner's call: those are the
  test types, and the API does not change in phase 10. Reopened when a real type (images,
  imports) is measured waiting behind another (§8.1).
- [x] **10.6b · Repeat D10** (decided in PC on a 12-core machine) on the target host: A18 with the
  worker on the box's two cores. Three runs: no stall or retry, the event loop at most 48 ms late;
  concurrency 5 holds. `RELAY_WORKER_CPUSET` runs an assertion's worker that way.
  ```
  _Both triggers are defined as measurements, not opinions._
  ```
- ~~**10.7 · Prune published `Outbox` rows.**~~ **Skipped 2026-12-16, by the owner.** _Deferred
  2026-12-01: a code change, and phase 10 changes no code for now._ The relay's query stays fast — the partial index
  `Outbox_pending_idx` holds only unpublished rows — but published rows are never deleted, so the
  table itself grows for the life of the system.
  ```
  _Found while building A.7, whose bulk re-drive grows the outbox fastest. Storage, not speed:
  the relay never reads a published row._
  ```

### Done when

- [x] The targets from 10.1 are met, or the gap is documented — every one met but D6a, documented
- [x] **A9 passes**
- [x] D6a is closed and D10 re-measured on the target host, with numbers attached — D6a measured
  and not split (§8.1); D10 holds on two cores

---

# M11 · Deployment

**Goal:** running on a real box, on a real domain, over HTTPS.
**Spec:** §3, §11, §15

### Tasks

- [x] **11.1 · Multi-stage Dockerfile**, non-root user, config from the environment only.
  Built in M10 (10.2a), for the box the load runs on; here it ships. Built on the server
  2026-12-04.
  ```
  _One image runs in any environment; nothing baked in._
  ```
- [x] **11.2 · Provision the VPS** — Ubuntu, non-root user, SSH keys, `ufw`. Done 2026-12-04 on an
  EC2 `t4g.small`: SSH from one address, with the key only; Docker; 2 GB of swap; IMDSv2 (§15.4).
  ```
  _The firewall is the boundary the PaaS used to own._
  ```
- [x] **11.3 · Caddy in front** — automatic HTTPS, a real domain. `relay-jobs.duckdns.org`, a free
  name, with a Let's Encrypt certificate (2026-12-04).
  ```
  _A reverse proxy without the certificate ceremony._
  ```
- [x] **11.4 · API + worker via compose** on the box; restart policies. Redis runs on the box too,
  beside them, as M10's load test assumed: it holds no work Postgres does not (a lost queue entry
  is dead-lettered by the sweep and re-driven), so it needs no managed backups. **Postgres too
  (D35, 2026-12-04)**, where this said managed: Neon's free hours run out by day 17 under the
  outbox relay's once-a-second read, and the other managed options cost money. The host is a
  `t4g.small` in Frankfurt (§15.4). `deploy/compose.yml` was rehearsed on the laptop and
  **deployed on 2026-12-04**. A reboot brought every service back with none restarted.
  ```
  _Self-hosting the app keeps ops in scope; with the database on the box, its backups are ours
  too._
  ```
- [x] **11.5 · Migrations as a release step**, never at image build. `migrate` in
  `deploy/compose.yml` runs once per `up`, before the API and the worker start. Applied every
  migration on the server's empty database, 2026-12-04.
  ```
  _A start command that exits is a crash loop; build has no database._
  ```
- [ ] **11.6 · Second API instance** → resolve **D13** and D8's multi-instance half. **Not done,
  decided 2026-12-04:** one API instance serves the demo, and the server has 2 GB. D13 stays
  deferred until a second instance is needed.
  ```
  _socket.io needs the Redis adapter **plus** websocket-only transport or sticky routing._
  ```
- [x] **11.7 · Backup and a rehearsed restore.** Ours since D35: a nightly `pg_dump` to S3, and a
  restore into an empty database, timed. `backup` in `deploy/compose.yml` and its scripts in
  `deploy/backup/`. **Rehearsed on the server 2026-12-04:** a 32 KB dump restored in 3 s, with
  all 10 tables equal by count and checksum (§15.4).
  ```
  _An unrehearsed backup is a hypothesis._
  ```
- [x] **11.8 · The prod bucket** — `relay-prod-s3-bucket`, 2026-12-04, opened by the instance's IAM
  role `relay-prod-server` rather than a user's keys. The CORS rule waits for a deployed dashboard.
  As written: set up as §13.4 does the dev one, with its own IAM user
  (`s3:ListBucket` included), plus a CORS rule for the dashboard's origin once PG serves one.
  ```
  _Without ListBucket a missing key answers 403, and a submit naming an expired upload fails
  with a 500. Without CORS a browser's presigned POST is refused, though every script and test
  passes._
  ```
- [x] **11.9 · Decide what the deployed worker may spend on AI** (D33) — a daily AI budget per
  account, counted from the cost each job records, before it gets a key; or it stays on the fake.
  **Decided 2026-12-09: it stays on the fake.** `deploy/compose.yml` sets `LLM_PROVIDER=fake`, and
  the server holds no key until PI limits each account's spend.
  ```
  _A key on a public server with no per-account limit lets any sign-up spend the owner's money._
  ```
- [x] **11.10 · Run A18 once on the VPS** — image batches on the real host's cores, where M10's box
  only stood in for them (D10, §15.3). **Passed 2026-12-04:** 100 images in 41 s with no stall;
  the loop at most 168 ms late and Redis 84 ms, with no CPU steal (§15.4).
  ```
  _Two pinned cores in a laptop's VM are a model of a 2-vCPU server, not one._
  ```

- [x] **11.11 · Releases deploy themselves.** A merge to `main` that passes CI builds the ARM
  images on GitHub, pushes them to GHCR, and releases them on the server through AWS Systems
  Manager. GitHub has no SSH and holds no AWS key; its role may send only `relay-release`, which
  takes a commit hash (§15.4). Added 2026-12-04, after the first releases were run by hand.
  **Done 2026-12-08:** `8827212` released by itself: images built in 3 min, released in 55 s,
  `/ready` answering. The trust policy names the repository by id (§15.4).
  ```
  _A release someone has to remember is one that waits, or gets done differently each time._
  ```

### Done when

- [x] The API answers over HTTPS on a real domain — `relay-jobs.duckdns.org`, 2026-12-04
- [x] A reboot brings both processes back unattended — 2026-12-04, none restarted
- [x] A restore from backup has been performed at least once — 2026-12-04, every table equal

### After M11 — found 2026-12-04

Found while rehearsing the deploy and refreshing the dashboard's guide (`relay-front/docs/relay/`).
None blocks the deploy. Each one that changes the contract is mirrored in that guide.

- [x] **Small fixes** — done 2026-12-05. `JOB_MAX_ATTEMPTS` removed rather than wired: the submit's
  default of 5 is the schema's, and no deployment set it.
  - `TRUST_PROXY=false` or blank stops the API at boot. The schema reads both as unset, but
    `ConfigService` then falls back to the raw string, which Express refuses
    (`src/config/env.schema.ts:41`, `src/configure-app.ts:36`).
  - Emails are not lowercased, so `Bob@x.com` and `bob@x.com` are two accounts
    (`src/auth/auth.schema.ts`).
  - `JOB_MAX_ATTEMPTS` is validated but never read; the submit default of 5 is hard-coded
    (`src/jobs/jobs.schema.ts:60`).
  - `TooManyApiKeysError` says "At most 1 API keys".
  - `GET /` still answers "Hello World".
  - `.env.example` names `CORS_ORIGINS=http://localhost:3000`; the dashboard runs on 3001.
- [x] **The written contract** — done 2026-12-05.
  - The OpenAPI introduction (`src/docs/api-docs.ts`) says refresh needs a token, offers a `GET`
    on uploads, leaves `details` out of the error shape, and calls every list newest first.
  - TECH_SPEC disagrees with the code on:
    - logout (it revokes every session, from the access token);
    - the bulk retry's caps (`ai.enrich` included);
    - `POST /jobs`'s answer (the full job and `replayed`);
    - a `read` key on uploads;
    - a role change (it reaches the token at the next refresh too);
    - `JOB_MAX_ATTEMPTS`.
- [x] **`MOCK` and `CHARGE` for the tests alone** — done 2026-12-09, asked by the owner: no seller
  needs them. Hidden rather than deleted, since 20 assertions, 10 integration files and the load
  tests run on them. `TEST_JOB_TYPES`, off by default, decides whether `POST /jobs` takes them;
  off, they are in neither the API nor `/docs` (§2, §11).
- [x] **What the dashboard lacks**, worked around in its guide for now:
  - `/auth/me`; refresh returns no user — done 2026-12-15;
  - `type` and `pipelineId` on `job.updated` — done 2026-12-15;
  - `GET /pipelines`, and a `pipelineId` filter on `/jobs` — done 2026-12-15;
  - product search and a total — done 2026-12-15;
  - password change and reset — the change done 2026-12-15; the reset **skipped 2026-12-16, by
    the owner**: it needs email, which Relay doesn't send;
  - a Claude outage that reaches its owner as more than "Internal error" — done 2026-12-15.
- [ ] **Sign-in through the dashboard's server.** If the dashboard signs users in from its own
  server, every user shares that server's address and its 10 logins a minute. Decide when the
  dashboard's host is: Caddy trusting that server's `X-Forwarded-For`, or the browser calling the
  API itself.

---

# Dependency order

```
M1 ─▶ M2 ─▶ M3 ─▶ M4 ─▶ M5 ─▶ M6 ─▶ M7 ─▶ M8 ─▶ M9 ─▶ M10 ─▶ M11
                        │      ▲                     │
                        └──────┘                     └── D6a resolved, D10 re-measured here
                 M5 must be stable before M6 begins.
```

M1–M4 are conventional API work. **M5 and M6 carry the system's core risk** and take
proportionally more of the schedule. M9 must precede M10 — an unautomated assertion cannot be
checked under load. M10 must precede M11, so the box is sized against measured numbers.

---

# PA · Handler registry, progress, cancellation

**Goal:** job types are pluggable, long jobs report progress, and a running job can be stopped.
**Spec:** §9.2, D21, D22, D25, D11 · _Consumes: D21, D22, D25, D11._

### Tasks

- [x] **A.1 ·** `Job.type` **becomes a string** (D21) — `JOB_TYPES` is derived from the submit
  union, so the Zod enum and the TS literal union cannot drift; the migration drops the
  `JobType` enum.
  ```
  _An enum makes every new type a migration, and Postgres enum labels can never be removed._
  ```
- [x] **A.2 ·** `JobHandler` **abstract base class** — `type`, `payloadSchema`, `execute(ctx,
  payload)`; the registry resolves by type via DI and the processor names no type. A base class
  rather than a bare interface because the payload re-parse belongs to every handler. No
  per-handler `queue`: one queue still carries every type (§8.1).
  ```
  _Adding a job type becomes adding one provider — and `Record<JobType, …>` in the module keeps
  "becomes" from meaning "forgets". Validate the payload at submit AND in the worker; the
  worker's copy is what protects it from a row written by another deploy, in either direction._
  ```
- [x] **A.3 ·** `JobContext` — `reportProgress` and `log`, on top of the job id and attempt it
  already carries. **Not** the idempotency key: it is unique per tenant while
  `SideEffect.effectKey` is unique globally, so a handler keying an effect on it would let one
  tenant suppress another's. `isCancelRequested` moves to A.6, with the column that backs it — a
  capability that always answers `false` is a lie written into a type handlers are told to trust.
  ```
  _Handlers get a capability object, not the Prisma client; what a handler may do is a
  deliberate list._
  ```
- [x] **A.4 ·** `progress Json?` **on** `Job`, written per batch under the `lease` ownership
  predicate (D7) **and** a `processed <=` predicate on the jsonb path, because a retry is the live
  attempt and counts from one again.
  ```
  _Progress is not a status transition, but a stale worker must still not overwrite it — and
  neither must the job's own second attempt._
  ```
- [x] **A.5 · Throttle the emits** — at most one per job per 500 ms, and always the final one.
  The window governs the **write** as well, since the two are one decision, and it is what bounds
  the write amplification a client can ask for with `steps: 100`. Leading-edge and trailing-edge:
  the first report goes at once so a bar starts moving, later ones replace each other, and
  `flush()` is exempt so the last value cannot be lost.
  ```
  _A 20k-row import at one event per row floods the socket and the client repaints uselessly._
  ```
- [x] **A.6 ·** `CANCELLED` **+** `cancelRequested` (D22), `POST /jobs/:id/cancel` and
  `JobContext.shouldStop()` — remove from the queue if it has not started, otherwise set the flag
  and let the handler exit at a batch boundary. Renamed from `isCancelRequested`: it is also true
  when the attempt has lost the job, so a handler asks one question at a boundary, not two.
  ```
  _You cannot safely kill code mid-flight. Cancellation is a request plus an acknowledgement,
  which is why it is two fields and not one status._
  ```
- [x] **A.7 · Bulk re-drive by filter** (D11) — type, error code, time range. One bounded batch
  per call, published through the outbox rather than enqueued directly, with `dryRun` and a
  required filter.
  ```
  _One dead letter is a row; four thousand is an operation._
  ```

### Done when

- [x] **A11 passes** — a cancelled mid-flight job ends `CANCELLED` with no effect beyond its last
  committed batch, and `cancelRequested` never strands a job that had already finished. _Proven
  with progress as the per-step effect; the ledger-count form is re-asserted in PB, where batches
  have real effects_
- [x] **A12 passes** — progress never goes backwards, and a stale attempt cannot write it
- [x] Adding a job type touches no file in `src/worker/` — the processor names no type and imports
  no handler; a type is a submit-union option and one `HANDLERS` entry, both in `src/jobs/`

---

# PB · Object storage, `Product` domain, `import.csv`

**Goal:** a 20 000-row CSV imports without timing out, resumes after a crash, and reports its bad
rows.
**Spec:** D26, D14, §7.1 · _Consumes: D26, D14._

### Tasks

- [x] **B.1 · AWS S3** (D29) — a dev bucket and a bucket-only IAM user, `@aws-sdk/client-s3`,
  `POST /uploads` returning a presigned **POST** for upload, and a short-expiry presigned `GET`
  for download. MinIO, planned here, was archived in 2026.
  ```
  _The API never streams a file body, and S3 — not the API — enforces the upload's size._
  ```
- [x] **B.2 ·** `Product` **model** — `UNIQUE (userId, sku)`, and the one-statement batch upsert
  (D30).
  ```
  _This constraint is what makes a replayed batch harmless, so the import never needs to know
  whether it has run before._
  ```
- [x] **B.3 · Stream and batch** — `csv-parse` in streaming mode, per-row Zod, upsert ~500 rows per
  transaction.
  ```
  _Never load the file into memory: the whole client problem is that the naive version dies on
  size._
  ```
- [x] **B.4 · Checkpoint and resume** (D26) — its own storage, not `result` and not `progress`;
  `redrive()` leaves it alone; `?from=start` forces a restart.
  ```
  _A re-drive asks "did this happen?", not "do it again" — the same semantic already settled for_
  `effectKey`_._
  ```
- [x] **B.5 · Error report** — invalid rows to `reports/<userId>/<jobId>.csv` in storage, a link
  signed on request by `GET /jobs/:id/error-report` rather than stored in the result, where it
  would expire; bad rows never fail the job, but `IMPORT_MOSTLY_INVALID` fails fast on a wrong file.
  ```
  _Distinguish "this data has problems" from "this is not the file you think it is"._
  ```
- [x] **B.6 · Cursor pagination** on `/jobs` and `/products` (D14).
  ```
  _A 20k-product catalog is where offset paging starts to hurt._
  ```

### Done when

- [x] **A13 passes** — 20 000 rows import with flat memory: live memory +2–3 MB over 2 000 rows,
  against a band of 18 MB; a worker that buffers the file reads +62 MB
- [x] **A14 passes** — `SIGKILL` mid-import resumes from the checkpoint; the final product count is
  exact and contains no duplicates
- [x] **A15 passes** — the same file submitted twice returns the first job
- [x] The error report is downloadable and its row numbers match the source file

---

# PC · `image.process`

**Goal:** product images become WebP variants, and a hostile `imageUrl` cannot reach anything
private.
**Spec:** §7.6, §7.7, D10 · _Consumes: D10._

### Tasks

- [x] **C.1 · Outbound request guard** — http/https only, **private and link-local ranges blocked
  after DNS resolution**, timeout, max body size, content-type check. §7.9.
  ```
  _Blocking by hostname is not enough: a name that resolves to 169.254.169.254 is the attack.
  Resolve first, check the address, then connect._
  ```
- [x] **C.2 ·** `sharp` **variants** at deterministic keys
  `products/{userId}/{productId}/{hash of source URL}/{size}.webp` (§6.3c) — the product's id, not
  its sku, which can hold `/` or spaces; the source URL's hash, so a slow job for a replaced URL
  writes beside the new image instead of over it.
  ```
  _A deterministic key makes a re-run overwrite with identical bytes, so idempotency needs no
  ledger here._
  ```
- [x] **C.3 · Transient vs permanent** — a 404, a non-image or a file that does not decode marks
  the product `FAILED` with the reason, and the batch goes on; a timeout or a 5xx leaves it
  `PENDING`, and the attempt fails after the rest so the retry redoes only it (D31).
  ```
  _First planned as a TerminalJobError that dead-letters the job: in a batch, that costs every
  other product its image for one bad URL._
  ```
- [x] **C.4 · Resolve D10** — measure BullMQ lock renewal while N image batches run. Decided:
  concurrency 5, renders in-process (D10).
  ```
  _Planned on the belief that a full threadpool delays lock renewal. Measured, it delays DNS
  lookups by about 130 ms and leaves the renewal — a socket command — at 3–5 ms._
  ```

### Done when

- [x] **A16 passes** — `http://localhost`, `http://169.254.169.254` and a DNS name resolving to a
  private address are all rejected (integration tier: the guard needs no process to attack)
- [x] **A17 passes** — a permanent error consumes one attempt, not the whole budget: `SUCCEEDED`
  at `attempts = 1`, the bad products `FAILED` (assertion tier: the real worker's guard against
  real S3 URLs)
- [x] **A18 passes** — image batches at the chosen concurrency do not trigger stalled redeliveries
  (a probe loaded into the real worker; fails with 5 stalls on a 40 s freeze)

---

# PD · `ai.enrich`

**Goal:** LLM output is treated as untrusted input, and provider rate limits slow the queue instead
of failing jobs.
**Spec:** D6a · _Consumes: D6a._

### Tasks

- [x] **D.1 ·** `LlmProvider` **interface** + `FakeLlmProvider` — deterministic, no API key, and
  able to simulate 429s and malformed JSON on demand. A directive in a product's name asks for
  each failure (§6.3d), so a test that runs real processes can ask for one through an import.
  ```
  _The fake is not a stand-in for the real one; it is the only way to test the failure paths the
  real one produces rarely and expensively._
  ```
- [x] **D.2 · A separate** `relay-ai` **queue with a** `limiter` **(resolves D6a)** and low
  concurrency. The outbox row records each job's queue, and everything that reads an entry reads
  it there; one processor class per queue, sharing the logic. A29 proves the limit slows only
  `ai.enrich`.
  ```
  _A BullMQ limiter is per-queue, so the rate limit itself forces the split — not a starvation
  measurement, which is what D6a was waiting for._
  ```
- [x] **D.3 · Zod-validate every item** — one corrective retry, then
  `enrichmentStatus = 'failed'`; a category outside the enum is rejected. Built before D.2, which
  needs a job to carry. `category` is a Postgres enum, and the write is conditional on the text
  the model was given — D.5's second half.
  ```
  _A hallucinated category is indistinguishable from a valid one until something checks. This is
  the lesson of the phase._
  ```
- [x] **D.4 · Honour 429s** — `queue.rateLimit(ms)` + `RateLimitError`, using `Retry-After`.
  `worker.rateLimit` is deprecated in BullMQ 6. The handler throws `JobRateLimitedError`; the
  processor pauses the queue and hands the attempt back uncounted. A20 proves the queue waits as
  long as the provider asked, and no longer: handed back without its own pause, a job waits out
  the rest of the limiter's window, up to 30 s.
  ```
  _Backpressure, not failure: the job has not failed, the provider is busy._
  ```
- [x] **D.5 ·** `enrichmentInputHash` **skip** + conditional update on write. A `FAILED` product
  is asked again. The first reply's answers are recorded before the corrective request, so a 429
  on it costs only the rest. A21 counts the model requests in the worker's log.
  ```
  _Re-running must cost nothing for unchanged products, and must never overwrite newer data._
  ```
- [x] **D.6 · Track** `tokensIn`, `tokensOut`, `estimatedCostUsd` per job, and add A21's cost
  check. Columns of the job, added to as each reply arrives by whichever attempt made it, and
  shown as `modelUsage`; the provider declares its price.

### Done when

- [x] **A19 passes** — malformed or out-of-schema output never reaches the database
- [x] **A20 passes** — simulated 429s slow the queue; no job fails because of one
- [x] **A21 passes** — re-running enrichment on unchanged products issues zero provider calls

---

# PE · Pipeline fan-out

**Goal:** one import fans out into enrichment and image batches and converges on a summary, with
partial failure as a first-class outcome.
**Spec:** D23, D24, D22 · _Consumes: D23, D24._

### Tasks

- [x] **E.1 ·** `Pipeline` **model** with a `pendingChildren` counter and aggregate counts.
  Specified first (§4.9, §6.3e): how a pipeline starts, what its import fans out into, and
  when it finishes. `Job` gains `pipelineId` and `pendingInPipeline`, the flag that lets each
  job take one off the counter once.
- [x] **E.2 · Children are our own rows** (D24), each with a **server-minted deterministic**
  idempotency key `pipeline:<id>:<stage>:<batch>` (D23), enqueued through the outbox.
  `POST /pipelines` writes the pipeline and its import; the import ends by fanning out the
  products its file names into the batches they need, in one transaction. A23 fails the import
  after its fan-out and proves the retry writes nothing twice.
  ```
  _`FlowProducer` would make Redis a second source of truth for pipeline structure and its
  children would bypass the outbox. Minting the key server-side also means
  `UNIQUE (userId, idempotencyKey)` makes the fan-out itself idempotent, for free._
  ```
- [x] **E.3 · The parent is written, with its outbox row, by the transaction that takes**
  `pendingChildren` **to zero.**
  Every finish of a pipeline's job leaves its place in its own transaction; the one that reaches
  zero writes `pipeline.finalize`, which sets the status and summary once. A24 stops both
  processes around the last batch's commit and proves the relay still delivers the parent.
  ```
  _Parent-runs-when-children-finish becomes a conditional UPDATE on a counter — the idiom the
  whole engine already uses — and the parent's outbox row is written in that same transaction._
  ```
- [x] **E.4 · Child-failure policy** — a failed batch does not fail the pipeline; the pipeline ends
  `completed_with_errors` (on `Pipeline`, never on `Job` — D22) and the batch stays re-drivable.
  Built by E.3's status rule; E.4 proves it. A22 takes the model down for one batch
  (`[llm:down]`), which dead-letters while its siblings succeed, then re-drives it.

### Done when

- [x] **A22 passes** — a failed child leaves the pipeline `completed_with_errors`, not failed
- [x] **A23 passes** — replaying the fan-out cannot create a second row for any batch
- [x] **A24 passes** — a crash between the last child committing and the parent being enqueued is
  recovered by the outbox relay

---

# PF · API keys and public docs

**Goal:** another system can drive Relay without a browser session.
**Spec:** §6 · _Consumes: nothing new._

### Tasks

- [x] **F.1 ·** `ApiKey` **model** — `prefix` shown in the UI, SHA-256 `hash`, `scopes`,
  `lastUsedAt`, `revokedAt`. The secret is displayed once and never stored. Specified first
  (§4.10, §6.3f); `POST /api-keys`, `GET /api-keys` and `POST /api-keys/:id/revoke`, one
  unrevoked key per account. The operator's control: `GET /admin/api-keys`,
  `POST /admin/api-keys/revoke` for every key or one seller's, and `API_KEYS_ENABLED` to turn keys
  off. Using a key is F.2.
  ```
  _Hash, not encrypt: nothing ever needs to read the key back, only to compare it._
  ```
- [x] **F.2 ·** `ApiKeyGuard` **beside** `JwtAuthGuard` — either satisfies a job endpoint.
  Each passes the other's credential on. A key reaches the jobs, pipelines, uploads and products
  controllers, `read` for a `GET` and `write` for the rest, and nothing for a person; it is looked
  up on every request, so a revoke needs no restart (A25), and its secret is in no row or log
  (A26).
- [x] **F.3 · Swagger** for the public surface, documenting api-key auth. `/docs` and
  `/docs/openapi.json`, drawn from the routes' Zod schemas; the answers' own schemas are checked
  against every public route's real answer in a test, so the reference cannot drift (§6.5).

### Done when

- [x] **A25 passes** — a revoked key is refused, and revocation takes effect without a restart
- [x] **A26 passes** — the plaintext key appears in no row and no log line

---

# PJ · A real model for `ai.enrich`

**Goal:** a product's category and tags can come from a real model, so the demo shows real
answers. Added 2026-11-26, ahead of M10: PD left the provider open and PI was its only home,
after the demo (D33).
**Spec:** §6.3d, §11, D33 · _Consumes: D33._

### Tasks

- [x] **J.1 ·** `ClaudeLlmProvider` behind `LlmProvider`, chosen by `LLM_PROVIDER` (`fake` by
  default and in every test tier), `LLM_MODEL` (Sonnet 5.5 by default) and the worker's
  `ANTHROPIC_API_KEY`. The reply held to a JSON schema and checked as before; a refusal fails
  the batch's products with its reason; a 429 with `Retry-After` pauses the queue, and the SDK
  retries nothing. The enrichment version raised, so every product is asked again.
  ```
  _The fake stays the default: no test, and no developer without a key, pays for a request._
  ```
- [x] **J.2 · Asked for real** — `npm run test:live` passes with a real key, and a pipeline run by
  the worker with `LLM_PROVIDER=claude` enriches a small catalog; the measured cost of a batch
  replaces the estimate in D33 and the README.
  ```
  _24 products, 2 batches, every category as expected: $0.017 on Sonnet 5.5, 6.5 s for 20._
  ```

### Done when

- [x] A real model categorizes an imported catalog, end to end, with its cost on each job
- [x] No test tier can reach the real model, whatever `.env` says

---

# PH · Presentation

- [x] README: problem → architecture diagram → the reliability guarantees and the assertion that
  proves each → screenshots → how to run. **Done 2026-12-09:** the diagram in Mermaid, which
  GitHub draws; the measured figures in place of screenshots; A3 run by its file's name.
- **Dropped 2026-12-09, by the owner:**
  - ~~`docker compose up` starts API, worker, Postgres, Redis, MinIO~~. The root compose file
    starts Postgres and Redis, and `deploy/compose.yml` with `compose.build.yml` runs the whole
    stack on a laptop.
  - ~~A 60-second demo script that includes killing a worker mid-run~~. A3 is that run.

### Done when

- [x] A reader who knows nothing about the project can run it and reproduce A3 from the README.
  **Done 2026-12-16:** `npm run test:assertions -- a3-crash-mid-charge`, run by the owner from the
  README alone with the local API and worker stopped, passed in 63 s.

---

# PI · Billing

**Goal:** a real Stripe subscription integration with plan limits enforced by the API.
**Spec:** [`docs/BILLING_SPEC.md`](BILLING_SPEC.md), written 2026-12-09 at the start of the phase,
against `stripe@23.3.0`. Free and Pro ($19), Stripe in test mode, the AI limit counted in products,
and a daily budget for the whole server (B1).
_Consumes: D27, D33._

### Tasks

I.1 and I.2 need no Stripe account, so they come first while the owner sets one up (B11).

- [x] **I.1 · Plans and their limits** — `Plan`, `Subscription`, `ApiKey.disabledAt`,
  `src/billing/plans.ts`, and `EntitlementsService` as the single answer to "what plan, which
  limits, how much used". Products and API keys read their limit from the plan, inside the
  transaction that acts on it. A plan change **disables** surplus keys and never deletes anything
  (B2, B3, B5)
  ```
  _Done 2026-12-09. Every account starts on Free; the tests that import more than 500 ask for Pro._
  ```
- [x] **I.2 · What the model may spend** — `UsageCounter` and `AiSpendDay`. `ai.enrich` takes the
  account's allowance through `SideEffect` with `effectKey = '<jobId>:quota'` (D27), so a retried
  batch cannot count twice, and checks the server's `AI_DAILY_BUDGET_USD` before every request
  (B6). Until now nothing limited it: the AI queue's 20 jobs a minute bound every account together
  ```
  _Done 2026-12-10. A refused batch asks nothing; its products fail saying why and when it resets._
  ```
- [x] **I.3 · Checkout and the Portal** — `StripeGateway`, `GET /billing`, `POST /billing/checkout`
  and `POST /billing/portal`; the contract mirrored in the dashboard's guide (B4.1, B4.2, B7)
  ```
  _Done 2026-12-11. Found on the way: a blank setting read back as '' (now validated values only),
  and login and register answering every new column of User (now named field by field)._
  ```
- [x] **I.4 · The webhook and the sync** — signature over the **raw** body, `StripeEvent` dedupe by
  `eventId`, the `billing` queue, and the account's row rebuilt by **fetching from Stripe**, never
  from an event's payload or the order events came in (B4.3, B4.4)
  ```
  _Done 2026-12-11. A sync that fails every attempt is not redelivered by Stripe, which had its 200:
  the owner resends it from Stripe's dashboard, or the customer's next event syncs the account._
  ```
- [x] **I.5 · Live in test mode** — the B9 run by hand with the Stripe CLI, then the server's
  webhook endpoint and env (B11)
  ```
  _Done 2026-12-14 (B9's record). Locally: subscribe, cancel, end and a resend, all as specified.
  On the server, after PI's merge: the endpoint, its four settings, then subscribe and cancel._
  ```
- [x] **I.6 · The real model on the server** — D33's condition met: the Console limit set,
  `LLM_PROVIDER=claude`, the key and `AI_DAILY_BUDGET_USD` in the server's env, and one pipeline
  enriched there
  ```
  _Done 2026-12-15. Compose passes the three from deploy/.env, the fake still the default. A
  pipeline of 4 on the server, Sonnet 5.5: 811 tokens in, 218 out, $0.0038, 4.7 s, real tags._
  ```

### Done when

- [x] The same webhook delivered twice changes state once; out-of-order events still converge —
  `billing-webhook.e2e-spec.ts`: an event stored and synced once however often Stripe delivers it,
  and every order of the events ending on what Stripe holds
- [x] Two parallel imports near the limit never exceed it in total — `products.e2e-spec.ts`: two
  imports at once take the last places and no more
- [x] Access is never granted without a verified webhook — `billing-webhook.e2e-spec.ts` refuses
  an event unsigned, signed with another secret, changed after signing or more than five minutes
  old, storing nothing; `billing.e2e-spec.ts`: a checkout grants nothing

# PK · Richer enrichment

**Goal:** `ai.enrich` gives a seller more than a category and tags: the product's attributes, a
title and meta description for search results, and a description for a product that has none,
read from its text and its photo. Added 2026-12-16 at the owner's request, after the backend was
closed; the photo joined it on 2026-12-17.
**Spec:** §4.7, §6.3d, §6.3e, D36 (written in K.1) · _Consumes: D36._

**What the model is given:** each product's sku, name and description, and its photo once
`image.process` has made it — the `medium` copy, at most 600 px a side, so at most 484 tokens.
Every new field is read from those and from nothing else: no price, no web search.

**Three pull requests,** each into `dev` and each on the one before: K.1–K.6 the text, K.7 the
photo, K.8 the order of a pipeline's jobs. K.9 is measured afterwards, by hand.

| Field | What | Longest | Empty (`null`) when |
|---|---|---|---|
| `brand` | as the text writes it | 50 | the text names none |
| `color` | as a shopper says it: `black`, `navy/white` | 40 | neither the text nor the photo shows one |
| `material` | `cotton`, `stainless steel` | 60 | the text names none |
| `size` | as the text writes it: `42`, `M`, `500 ml` | 30 | the text names none |
| `gender` | `male`, `female` or `unisex` | — | the text neither states nor plainly implies it (`men's` implies it) |
| `ageGroup` | `adult`, `kids`, `toddler`, `infant` or `newborn` | — | the same |
| `seoTitle` | the title a search result shows | 60 | never: every product gets one |
| `seoDescription` | the meta description under it | 160 | never |
| `generatedDescription` | 2–4 sentences from the facts in the name and the photo | 1 000 | the product has a description of its own, or its name and photo say too little to describe it (`Mug`, `SKU-4471`, no photo) |

`gender` and `ageGroup` take Google Shopping's values, so a feed can carry them as they are.

**The rules the instructions and the check hold:**
- **Facts only from the text.** What the name and description do not state is `null`. The
  model's general knowledge may say what a kind of product is for, never a fact about this one:
  no material, measurement, compatibility or certification the text does not give, even for a
  product it recognises. An invented fact on a store's page is false advertising.
- **A photo shows what is visible, nothing more:** color, pattern, shape, visible parts (a zip, a
  hood, a handle), how many items a set holds. Never a material — leather and its imitation look
  alike — a size, or a brand the text does not name. The text wins where the two disagree.
- **The owner's `description` is never written.** The generated one has a column of its own:
  the seller's text stays theirs; `description` is in the enrichment hash, so writing it would
  make the product read as changed and enrich itself again; and a re-import of the same file
  would erase it.
- A generated description for a product that has its own is dropped, not refused: it harms
  nothing, and refusing it would pay for a corrective request.
- A value over its length, or outside its enum, is refused as an off-list category is: one
  corrective request, then `FAILED`.

### Tasks

- [x] **K.1 · The columns** — a migration: enums `Gender` and `AgeGroup`, the nine nullable
  columns on `Product`, each set only when `enrichmentStatus = 'READY'`, by a CHECK, as `tags`
  are. TECH_SPEC §4.7, and **D36**: columns, not one JSON column, since two of them are enums the
  database should hold to, and a later filter by brand or color is then a plain query.
  Integration tests: each CHECK and each enum refuses.
- [x] **K.2 · The question and the check** — the instructions rewritten with the fields, their
  limits and the facts-only rule, and told to write a description only for a product whose
  `description` is `null`. `REPLY_SCHEMA` gains the fields, nullable, with the two enums as
  enums; the lengths are in the instructions and in `checkReply`, as the tags' are.
  `ENRICHMENT_VERSION` goes to 3, so every product is asked again the next time it is named.
  Unit tests: each limit refused with a reason the corrective request can use; `null` accepted
  where the table allows it and refused for the SEO pair; a description for a product with one
  dropped.
- [x] **K.3 · The fake** — deterministic answers for every new field: the brand the name's first
  word, a color, size or gender only when the name holds one of a short list of words, the SEO
  pair built from the name and category, and a description only for a product without one. A
  directive, `[llm:overlong]`, answers with a 61-character SEO title, and A19 gains it: refused,
  asked again, never stored.
- [x] **K.4 · Recorded** — `recordEnrichmentReady` writes every field;
  `recordEnrichmentFailed` clears them, as it clears the category and tags. Integration tests in
  `ai-enrich.e2e-spec.ts`: every field written; the owner's description never touched; a
  generated description only for a product without one; a product re-imported with a
  description reads as `PENDING`, and its next enrichment clears the generated one.
- [x] **K.5 · Shown** — in `GET /products`, `enrichment` when `READY` gains `attributes`
  (the six, each `null` when unknown), `seo: { title, description }` and
  `generatedDescription`. The OpenAPI schema with it; a dated bullet and the product's shape in
  `relay-front/docs/relay/api.md`. Integration tests on the response.
- [x] **K.6 · The spec and the README** — §6.3d rewritten for the new fields and rules; §18; the
  README's lines on enrichment.
  ```
  _Done 2026-12-17. K.2–K.5 are one commit: the check's answer is the type the API shows and the
  write stores, so none of them builds alone. Enum values are checked exactly, as the category's
  are, though the API does not promise their capitals: a wrong one gets the corrective request._
  ```
- [x] **K.7 · The photo** — the worker reads the `medium` copy of each product whose image is
  `READY` for its current URL and sends it, as base64, beside that product's text; one whose
  image failed, or that has none, is asked from its text. The instructions say what a photo may
  and may not tell. The enrichment hash takes in the photo's source URL, so a new photo asks
  again. A refusal sends the corrective request without photos: one photo a model declines
  would otherwise fail its 19 neighbours twice. A timed-out request counts each photo at
  Claude's `⌈w/28⌉ × ⌈h/28⌉` tokens in its worst case. The fake answers a product with a photo
  so a test can tell it was seen. An `ai.enrich` submitted on its own uses a photo that is ready
  and does not wait for one.
  ```
  _Done 2026-12-17. An answer made without the photo — its file gone, or declined — is recorded
  as made from the photo the product had: asking again would meet the same file or refusal._
  ```
- [x] **K.8 · Photos first in a pipeline** — the import's fan-out sends a product whose image is
  not yet `READY` to an `image.process` batch only; that batch, as it ends, writes the
  `ai.enrich` batches for its products — each image it made or failed — raising `pendingChildren`
  while it still holds its own 1, as the import does (D24), under keys
  `pipeline:<id>:images:<n>:enrich:<m>`, guarded as the import's fan-out is. A product without
  an image, or whose image is already `READY`, is batched for `ai.enrich` by the import, as now.
  A dead-lettered image batch hands nothing on; re-driving it does. A23 and A24 gain the image
  batch's fan-out: written once, and the pipeline not lost.
  _Done 2026-12-17, with one correction: re-driving a dead-lettered image batch hands nothing on
  either. Re-driven, it no longer holds a place in the pipeline, which may have finished, and the
  fan-out writes nothing for such a job. Its products are enriched when next imported or named
  (D37)._
- [x] **K.9 · Measured** — later, by hand, billed to the owner's key. `npm run test:live` asks
  about products whose answers are known: a named brand, a `men's` product, `Mug` alone (no
  description, no attributes), and one with a photo whose color the name does not give. The same sample run on Sonnet 5.5 and Haiku 5.5 and compared.
  A batch of 20 timed against the 60 s timeout and `MAX_TOKENS`, its answers now several times
  longer: if it does not fit, the batch splits or the timeout grows. The cost per product
  set against Pro's 5 000 products a month at $19, and the "$0.013 a batch" in the README,
  `deploy/.env.example` and BILLING_SPEC replaced, with the `AI_DAILY_BUDGET_USD` guide. Also
  seen on the real model, which no test can show (review of 2026-12-17): that it takes a WebP
  photo in base64 with the reply schema and the fallback beta; how it refuses with photos
  attached; whether it copies or obeys text printed in a photo; and whether the key's
  input-tokens-a-minute limit, with some 10 000 more tokens a request, binds before the 20
  requests a minute `AI_QUEUE_LIMIT_MAX` assumes.
  _Done 2026-12-17, `test/live/claude-pk.live-spec.ts`. Both models gave every known answer
  right: Nike, `male`, mesh, 350 ml, ceramic from the text; red and beige from the photos only;
  nothing for `Mug`; the link and phone number printed on the tote not copied. WebP in base64
  with the schema and the fallback beta works. A batch of 20 with photos: Sonnet 18.2 s,
  12 579 tokens in, 3 689 out, $0.062 ($0.0031 a product, $15.50 for 5 000); Haiku 17.9 s,
  5 095 out, $0.0038 ($0.95 for 5 000). Far inside the 60 s timeout and 16 000 tokens: no
  split needed. The key allows 4 000 requests, 2 000 000 input and 400 000 output tokens a
  minute: the queue's 20 a minute are far below. Not seen: a refusal with photos — none
  happened. **Open:** on Sonnet, a Pro store enriched in full with photos costs $15.50 of its
  $19; on Haiku, $0.95._

### Done when

- [x] An imported catalog comes back with attributes and an SEO title and meta for each product,
  and a description only for those that had none
- [x] Enrichment never changes the owner's own text
- [x] An answer outside a limit is refused and asked again, never stored (A19)
- [x] In a pipeline, a product with a photo is enriched after its photo is made, and from it
- [x] A product whose text and photo say too little gets no description and no attributes rather
  than invented ones — on the real model, in K.9

**Not in this phase:** an export, accepting or editing a suggestion in Relay, filtering by
attribute, translations, attributes from columns of the import file.

---

# Later · What the review fixes parked

The review of PC–PE (2026-11-24) proposed these too. Each is sound, and none is a bug: they make
the code easier to change, at the cost of a change wide enough to deserve its own branch and test
pass. Listed so they are not lost; R.5 did the small ones.

- [x] **One accept flow for a submit and a pipeline.** `PipelinesService.start` copies `submit`'s
  upload check and its replay on a taken idempotency key, and injects `JobsService` only for
  `publishNow`. Extract `isOwnUpload` beside the upload keys, and `publishNow` into a publisher in
  `jobs/delivery/` that both services inject — done 2026-12-15, with the replay's hash check
  beside `requestHash`
- [x] **One owner of the `Pipeline` row.** The finalize handler is the only handler given
  `PrismaService`, and writes the pipeline's final status itself while `JobTransitionService` writes
  its counter. Move the finalize read and write beside `leavePipeline` — done 2026-12-15
- [x] **One list of queues.** It is kept in five places: `QUEUES`, `JobQueues`, and
  `BullModule.registerQueue` and the providers in both root modules. A `JobDeliveryModule` built
  from `QUEUES`, imported by both roots — done 2026-12-15
- [x] **`JobsProcessor.run()` split by outcome.** About 250 lines, one `catch` holding the
  cancellation, the shutdown hand-back, the rate limit and the failure. Private methods that each
  return the attempt's outcome — done 2026-12-15
- [x] **Shared test setup.** Some 15 specs copy a register-and-clean-up wrapper, and three the
  upload of a CSV through a slip. A tracked-accounts helper and `uploadCsv` in `test/support`,
  which would also delete the accounts the harness creates — it deletes none today — done
  2026-12-15
- [x] **The product status columns as an enum.** `imageStatus` and `enrichmentStatus` are text with
  a `CHECK`, every other status a Prisma enum. The code now types them as `Conclusion`; the enum
  is a migration — done 2026-12-15, `20261215120000_product_conclusion_enum`
- [x] **One way to read an import's file.** `import.csv` opens the upload and pipes it through the
  parser in three places that differ only in what consumes the rows — done 2026-12-15
- [x] **One formatter of Zod issues**, for a model's reply and an import's row alike — done
  2026-12-15
- [x] **A18 to prove the batches ran at once.** It shows none stalled, not that two overlapped —
  done 2026-12-15
- [ ] **A14's eleven claims.** Twice on 2026-11-25 the import was claimed 11 times in a second
  with one queue delivery in Redis, then passed seven runs in a row on a clean database. Not
  explained; look again if CI shows it. Checked 2026-12-15: none of the last 60 CI runs failed on
  it
