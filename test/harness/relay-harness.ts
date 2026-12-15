import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';
import { io, type Socket } from 'socket.io-client';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import type {
  Job,
  JobStatus,
  Prisma,
} from '../../src/generated/prisma/client.js';
import {
  JOBS_QUEUE,
  QUEUES,
  messageId,
} from '../../src/jobs/delivery/job-queue.js';
import { workerEnvSchema } from '../../src/config/env.schema.js';
import { postUploadForm } from '../support/upload-form.js';
import { deleteUsers, putOnPlan } from '../support/db.js';
import type { Plan } from '../../src/generated/prisma/enums.js';

const QUEUE_PREFIX = 'bull:relay-jobs';

// What a worker in a container is given, by name: what its config reads, and
// what the AWS SDK and Node read for themselves. Not the whole environment —
// the host's PATH and HOME mean nothing inside the image.
const BOXED_WORKER_ENV = [
  ...Object.keys(workerEnvSchema.shape),
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'NODE_OPTIONS',
  'UV_THREADPOOL_SIZE',
];

// The host's Postgres and Redis, as a container reaches them.
const viaHostGateway = (url: string | undefined) => {
  if (url === undefined) {
    return url;
  }

  const parsed = new URL(url);

  if (['localhost', '127.0.0.1'].includes(parsed.hostname)) {
    parsed.hostname = 'host.docker.internal';
  }

  return parsed.toString();
};

// Each harness binds its own port. Sharing one meant a slow-to-die API from the
// previous test file still held it, the new one exited with EADDRINUSE, and the
// health check was then satisfied by the old process — so a test could run
// against a server started with entirely different environment variables.
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();

    probe.once('error', reject);
    probe.listen(0, () => {
      const address = probe.address();

      if (address === null || typeof address === 'string') {
        probe.close(() => reject(new Error('could not reserve a port')));

        return;
      }

      probe.close(() => resolve(address.port));
    });
  });

export interface Account {
  id: string;
  email: string;
  token: string;
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
}

/** A `job.updated` event, as a client receives it. */
export interface JobEvent {
  id: string;
  type: string;
  pipelineId: string | null;
  status: string;
  progress?: unknown;
}

// A real OS process, so a test can do to it what production does: SIGKILL it
// mid-handler, or SIGSTOP it to simulate a frozen event loop.
export class ProcessHandle {
  private output = '';

  /**
   * @param container The worker's container, when it runs in one: `child` is
   *   then only the docker CLI attached to it, and a signal to the CLI would
   *   leave the worker running, so signals go to the container.
   */
  constructor(
    readonly name: string,
    private readonly child: ChildProcess,
    private readonly container?: string,
  ) {
    child.stdout?.on('data', (chunk) => (this.output += String(chunk)));
    child.stderr?.on('data', (chunk) => (this.output += String(chunk)));
  }

  get log() {
    return this.output;
  }

  get pid() {
    return this.child.pid;
  }

  get exitCode() {
    return this.child.exitCode ?? undefined;
  }

  // Not exitCode alone: a Nest process re-raises the signal it shut down on,
  // and a process ended by a signal has no exit code.
  get exited() {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  count(pattern: string | RegExp) {
    const matches = this.output.match(
      typeof pattern === 'string'
        ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
        : new RegExp(pattern, 'g'),
    );

    return matches?.length ?? 0;
  }

  signal(signal: NodeJS.Signals) {
    // Not `child.killed`: that flag only records that some signal was sent, so
    // testing it would suppress the SIGKILL that has to follow a SIGCONT and
    // leave the process running. Every harness used to leak its last-signalled
    // children this way, and the survivors then drained the next file's jobs.
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }

    try {
      if (this.container === undefined) {
        this.child.kill(signal);
      } else {
        execFileSync('docker', ['kill', `--signal=${signal}`, this.container], {
          stdio: 'ignore',
        });
      }
    } catch {
      // ESRCH, or no such container — it exited between the check and the
      // signal.
    }
  }

  // Killing is not the same as being gone: the port stays bound and the worker
  // keeps consuming jobs until the kernel has reaped the process.
  terminate(timeoutMs = 10_000) {
    return new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        resolve();

        return;
      }

      const done = setTimeout(resolve, timeoutMs);

      this.child.once('exit', () => {
        clearTimeout(done);
        resolve();
      });

      // A frozen process must be thawed before it can be reaped.
      this.signal('SIGCONT');
      this.signal('SIGKILL');
    });
  }

  sigkill() {
    this.signal('SIGKILL');
  }

  freeze() {
    this.signal('SIGSTOP');
  }

  thaw() {
    this.signal('SIGCONT');
  }
}

export class RelayHarness {
  readonly prisma: PrismaClient;
  readonly redis: Redis;

  readonly baseUrl: string;

  private readonly processes: ProcessHandle[] = [];
  private readonly sockets: Socket[] = [];
  // Every account signUp() made: stop() deletes them, with all they own.
  private readonly accounts: string[] = [];
  private jobQueue?: Queue;

  private constructor(private readonly port: number) {
    this.baseUrl = `http://localhost:${port}`;
    this.prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
    });
    this.redis = new Redis(process.env.REDIS_URL!);
  }

  static async create() {
    const harness = new RelayHarness(await freePort());

    await harness.prisma.$connect();
    // A limiter's window is kept in Redis for the whole queue and outlives the
    // workers that opened it, so a file whose worker ran AI jobs would hand
    // the next file a window already partly spent: A29's limit of one a second
    // then waits out the rest of a minute. Each file starts with none.
    await harness.redis.del(QUEUES.map((queue) => `bull:${queue}:limiter`));

    return harness;
  }

  // ─── processes ───────────────────────────────────────────────────────────

  private spawnNode(name: string, entry: string, env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [entry], {
      // Vitest sets NODE_ENV=test, and the logger treats that as 'silent'
      // (logger.params.ts). Inheriting it would leave every spawned process
      // mute, so the assertions that read a worker's log would silently see
      // nothing rather than fail.
      env: {
        ...process.env,
        NODE_ENV: 'development',
        LOG_LEVEL: 'info',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const handle = new ProcessHandle(name, child);

    this.processes.push(handle);

    return handle;
  }

  async startApi(env: NodeJS.ProcessEnv = {}) {
    const api = this.spawnNode('api', 'dist/main.js', {
      PORT: String(this.port),
      ...env,
    });

    await this.waitUntil(
      async () => {
        if (api.exitCode !== undefined) {
          throw new Error(
            `the API exited before answering /health:\n${api.log}`,
          );
        }

        const response = await fetch(`${this.baseUrl}/health`).catch(
          () => undefined,
        );

        return response?.ok ? true : undefined;
      },
      { timeoutMs: 30_000, label: 'the API to answer /health' },
    );

    return api;
  }

  startWorker(name = 'worker', env: NodeJS.ProcessEnv = {}) {
    // The assertions about the model make it fail through product names.
    const workerEnv = { FAKE_LLM_DIRECTIVES: 'true', ...env };
    const cpuset = process.env.RELAY_WORKER_CPUSET;

    return cpuset === undefined
      ? this.spawnNode(name, 'dist/worker.js', workerEnv)
      : this.spawnBoxedWorker(name, cpuset, workerEnv);
  }

  /**
   * The worker as the load box runs it (TECH_SPEC §15.3): its image,
   * `relay-api:load`, pinned to the cores `RELAY_WORKER_CPUSET` names, so an
   * assertion measures it on a small host's cores rather than this machine's.
   * Postgres and Redis stay the host's. The image is built by
   * `docker compose -f load/compose.yml build api`, not here.
   */
  private spawnBoxedWorker(
    name: string,
    cpuset: string,
    env: NodeJS.ProcessEnv,
  ) {
    const container = `relay-${name}-${randomUUID().slice(0, 8)}`;
    const given: NodeJS.ProcessEnv = {
      ...process.env,
      LOG_LEVEL: 'info',
      ...env,
      // The image has no pino-pretty, which development's logger loads.
      NODE_ENV: 'production',
    };
    const boxed: NodeJS.ProcessEnv = {
      ...given,
      DATABASE_URL: viaHostGateway(given.DATABASE_URL),
      REDIS_URL: viaHostGateway(given.REDIS_URL),
      // A module loaded beside the worker, such as A18's probe, from the
      // repo's test/ mounted where the image keeps the app.
      NODE_OPTIONS: given.NODE_OPTIONS?.replaceAll(process.cwd(), '/app'),
    };
    const child = spawn(
      'docker',
      [
        'run',
        '--rm',
        `--name=${container}`,
        `--cpuset-cpus=${cpuset}`,
        '--memory=1g',
        '--add-host=host.docker.internal:host-gateway',
        `--volume=${resolve('test')}:/app/test:ro`,
        // By name only: docker reads each value from its own environment, so
        // no credential is ever on a command line.
        ...BOXED_WORKER_ENV.filter((key) => boxed[key] !== undefined).flatMap(
          (key) => ['--env', key],
        ),
        'relay-api:load',
        'node',
        'dist/worker.js',
      ],
      { env: boxed, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const handle = new ProcessHandle(name, child, container);

    this.processes.push(handle);

    return handle;
  }

  async stop() {
    for (const socket of this.sockets) {
      socket.close();
    }

    // Awaited, not fired and forgotten: a surviving worker would go on
    // consuming jobs belonging to the next test file.
    await Promise.all(this.processes.map((handle) => handle.terminate()));

    await this.jobQueue?.close();

    // After the processes are gone, so no worker writes behind the delete;
    // disconnected even if the delete fails, or the test run never exits.
    try {
      await deleteUsers(this.prisma, this.accounts);
    } finally {
      await this.prisma.$disconnect();
      this.redis.disconnect();
    }
  }

  // ─── waiting ─────────────────────────────────────────────────────────────

  // Tests wait for a condition rather than for a duration. A fixed sleep is
  // what made the first version of A3b measure jobs that were still running.
  async waitUntil<T>(
    probe: () => Promise<T | undefined>,
    {
      timeoutMs = 60_000,
      intervalMs = 200,
      label = 'condition',
    }: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      const result = await probe();

      if (result !== undefined) {
        return result;
      }

      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  /** Waits for a pipeline to finish, whatever it finished as. */
  waitForPipeline(pipelineId: string, timeoutMs = 60_000) {
    return this.waitUntil(
      async () => {
        const pipeline = await this.prisma.pipeline.findUnique({
          where: { id: pipelineId },
        });

        return pipeline && pipeline.status !== 'RUNNING' ? pipeline : undefined;
      },
      { timeoutMs, label: `pipeline ${pipelineId} to finish` },
    );
  }

  waitForJobStatus(jobId: string, statuses: JobStatus[], timeoutMs = 60_000) {
    return this.waitUntil(
      async () => {
        const job = await this.job(jobId);

        return job && statuses.includes(job.status) ? job : undefined;
      },
      { timeoutMs, label: `job ${jobId} to reach ${statuses.join(' or ')}` },
    );
  }

  waitForCount(
    userId: string,
    where: Prisma.JobWhereInput,
    expected: number,
    timeoutMs = 60_000,
  ) {
    return this.waitUntil(
      async () =>
        (await this.prisma.job.count({ where: { userId, ...where } })) ===
        expected
          ? true
          : undefined,
      {
        timeoutMs,
        label: `${expected} jobs matching ${JSON.stringify(where)}`,
      },
    );
  }

  waitForDrain(userId: string, timeoutMs = 120_000) {
    return this.waitUntil(
      async () =>
        (await this.prisma.job.count({
          where: { userId, status: { in: ['QUEUED', 'RUNNING'] } },
        })) === 0
          ? true
          : undefined,
      { timeoutMs, label: 'every job to reach a terminal state' },
    );
  }

  waitForLog(handle: ProcessHandle, pattern: RegExp, timeoutMs = 30_000) {
    return this.waitUntil(
      async () => (pattern.test(handle.log) ? true : undefined),
      { timeoutMs, label: `${handle.name} to log ${pattern}` },
    );
  }

  // ─── http ────────────────────────────────────────────────────────────────

  async request<T = any>(
    path: string,
    init: RequestInit = {},
  ): Promise<ApiResponse<T>> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...init.headers },
    });

    return {
      status: response.status,
      body: (await response.json().catch(() => null)) as T,
    };
  }

  /**
   * A new account, logged in. On Free like every new account unless `plan`
   * says otherwise: a test importing more than Free's 500 products asks for
   * Pro.
   */
  async signUp(label = 'user', plan: Plan = 'FREE'): Promise<Account> {
    const email = `${label}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}@example.com`;
    const password = 'password123';

    await this.request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });

    const { body } = await this.request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { email },
    });

    this.accounts.push(user.id);

    if (plan !== 'FREE') {
      await putOnPlan(this.prisma, user.id, plan);
    }

    return { id: user.id, email, token: body.data.accessToken };
  }

  submit(
    account: Account,
    payload: Record<string, unknown>,
    idempotencyKey = `k-${Math.random().toString(36).slice(2)}`,
  ) {
    return this.request('/jobs', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${account.token}`,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
  }

  /** Starts a pipeline over an upload, as `POST /pipelines` (§6.3e). */
  startPipeline(
    account: Account,
    key: string,
    idempotencyKey = `k-${Math.random().toString(36).slice(2)}`,
  ) {
    return this.request('/pipelines', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${account.token}`,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ key }),
    });
  }

  /**
   * Uploads a file the way a client does — a slip from the API, then the file
   * straight to S3 — and returns the key a job then names.
   */
  async upload(account: Account, csv: string) {
    const { body } = await this.request('/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${account.token}` },
    });

    const sent = await postUploadForm(body.data, csv);

    if (sent.status !== 204) {
      throw new Error(
        `S3 refused the upload: ${sent.status} ${await sent.text()}`,
      );
    }

    return body.data.key as string;
  }

  products(userId: string) {
    return this.prisma.product.findMany({ where: { userId } });
  }

  fetchJob(account: Account, jobId: string) {
    return this.request(`/jobs/${jobId}`, {
      headers: { Authorization: `Bearer ${account.token}` },
    });
  }

  fetchPipeline(account: Account, pipelineId: string) {
    return this.request(`/pipelines/${pipelineId}`, {
      headers: { Authorization: `Bearer ${account.token}` },
    });
  }

  redrive(account: Account, jobId: string) {
    return this.request(`/jobs/${jobId}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${account.token}` },
    });
  }

  redriveMatching(account: Account, filter: Record<string, unknown>) {
    return this.request('/jobs/retry', {
      method: 'POST',
      headers: { Authorization: `Bearer ${account.token}` },
      body: JSON.stringify(filter),
    });
  }

  cancel(account: Account, jobId: string) {
    return this.request(`/jobs/${jobId}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${account.token}` },
    });
  }

  // ─── realtime ────────────────────────────────────────────────────────────

  /**
   * A socket on the API's `/events` namespace, opened the way a client opens
   * one, and closed by {@link stop}. Rejects when the handshake is refused.
   */
  connectEvents(token?: string) {
    return new Promise<Socket>((resolve, reject) => {
      const socket = io(`${this.baseUrl}/events`, {
        auth: { token },
        transports: ['websocket'],
        // A test that drops a connection does so on purpose and opens a new
        // one itself; a client library reconnecting behind its back would
        // hide the gap the test is about.
        reconnection: false,
      });

      this.sockets.push(socket);
      socket.on('connect', () => resolve(socket));
      socket.on('connect_error', reject);
    });
  }

  // ─── state ───────────────────────────────────────────────────────────────

  job(jobId: string): Promise<Job | null> {
    return this.prisma.job.findUnique({ where: { id: jobId } });
  }

  jobs(userId: string) {
    return this.prisma.job.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
  }

  countByStatus(userId: string, status: JobStatus) {
    return this.prisma.job.count({ where: { userId, status } });
  }

  sideEffects(userId: string) {
    return this.prisma.sideEffect.findMany({ where: { job: { userId } } });
  }

  outbox(jobId: string) {
    return this.prisma.outbox.findMany({
      where: { jobId },
      orderBy: { id: 'asc' },
    });
  }

  // ─── queue ───────────────────────────────────────────────────────────────

  // The queue entry is keyed by the Outbox row, not the job (§7.5a), so a test
  // that wants Redis state has to resolve the row first.
  private async latestMessageId(jobId: string) {
    const [row] = await this.prisma.outbox.findMany({
      where: { jobId },
      orderBy: { id: 'desc' },
      take: 1,
    });

    return row ? messageId(jobId, row.id) : undefined;
  }

  async queueEntry(jobId: string) {
    const id = await this.latestMessageId(jobId);

    if (!id) {
      return undefined;
    }

    const hash = await this.redis.hgetall(`${QUEUE_PREFIX}:${id}`);

    return Object.keys(hash).length > 0 ? hash : undefined;
  }

  /**
   * When `queue` let the job's latest delivery start: BullMQ's `processedOn`,
   * stamped as the entry became active, which is the moment a limiter decides.
   * Not the claim's `startedAt`, which adds the worker's own latency on top:
   * the first claim after a worker starts pays for its cold start.
   *
   * @returns Unix milliseconds, or `undefined` before the entry has started.
   */
  async releasedAt(jobId: string, queue: string) {
    const id = await this.latestMessageId(jobId);
    const processedOn = id
      ? await this.redis.hget(`bull:${queue}:${id}`, 'processedOn')
      : null;

    return processedOn ? Number(processedOn) : undefined;
  }

  // A4 needs a delivery of a job that is already terminal. A fresh queue entry
  // for the same job id is what a duplicate delivery looks like to the worker.
  async redeliver(jobId: string) {
    const job = await this.prisma.job.findUniqueOrThrow({
      where: { id: jobId },
    });

    this.jobQueue ??= new Queue(JOBS_QUEUE, {
      connection: { url: process.env.REDIS_URL },
    });

    return this.jobQueue.add(
      job.type,
      { jobId, correlationId: job.correlationId },
      { jobId: `${jobId}.redeliver-${Date.now()}`, attempts: 1 },
    );
  }

  async expireQueueLock(jobId: string) {
    const id = await this.latestMessageId(jobId);

    if (id) {
      await this.redis.del(`${QUEUE_PREFIX}:${id}:lock`);
    }
  }
}
