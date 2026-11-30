// After a run (TECH_SPEC §15.3): waits for every job to end, then checks the
// targets only the database can answer — none lost (A2), every charge once
// (A3), each job run once, the drain, keeping up, CHARGE's wait (D6a) — and
// sums up each container's CPU and memory. k6 has already checked the rest.
// Writes results/<run>/summary.json, and exits 1 when a target is missed.
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../dist/generated/prisma/client.js';

const RUN_ID = process.env.RUN_ID;
const SCENARIO = process.env.SCENARIO;
const DRAIN_TIMEOUT_MS = 10 * 60_000;
// The jobs the killed worker held may each need a second attempt; at
// WORKER_CONCURRENCY it holds at most five.
const RETRIES_ALLOWED = SCENARIO === 'kill' ? 5 : 0;

const dir = new URL(`./results/${RUN_ID}/`, import.meta.url);
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const count = async (sql) =>
  Number((await prisma.$queryRawUnsafe(sql))[0].count);

const unfinished = () =>
  count(
    `SELECT count(*) FROM "Job" WHERE status IN ('QUEUED', 'RUNNING')`,
  );

const deadline = Date.now() + DRAIN_TIMEOUT_MS;

while ((await unfinished()) > 0 && Date.now() < deadline) {
  await sleep(2000);
}

const k6 = JSON.parse(await readFile(new URL('k6.json', dir), 'utf8'));
const accepted = k6.metrics.submits_accepted?.count ?? 0;

const [jobs] = await prisma.$queryRawUnsafe(`
  SELECT count(*)::int AS total,
         count(*) FILTER (WHERE status IN ('SUCCEEDED', 'DEAD_LETTERED', 'CANCELLED'))::int AS terminal,
         count(*) FILTER (WHERE status IN ('QUEUED', 'RUNNING'))::int AS unfinished,
         count(*) FILTER (WHERE status = 'SUCCEEDED')::int AS succeeded,
         count(*) FILTER (WHERE status = 'DEAD_LETTERED')::int AS dead_lettered,
         count(*) FILTER (WHERE attempts > 1)::int AS retried,
         count(*) FILTER (WHERE type = 'CHARGE' AND status = 'SUCCEEDED')::int AS charges,
         extract(epoch FROM max("finishedAt") - max("createdAt"))::float AS drain_s
  FROM "Job"`);

const [effects] = await prisma.$queryRawUnsafe(`
  SELECT count(*)::int AS rows, count(DISTINCT "jobId")::int AS jobs FROM "SideEffect"`);

// Time from submit to first claim, and from claim to finish, by job type.
const timings = await prisma.$queryRawUnsafe(`
  SELECT type,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM "startedAt" - "createdAt"))::float AS wait_p95_s,
         max(extract(epoch FROM "startedAt" - "createdAt"))::float AS wait_max_s,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM "finishedAt" - "startedAt"))::float AS run_p95_s
  FROM "Job" GROUP BY type ORDER BY type`);

// Submitted and finished per minute of the run; the last, partial minute is
// left out, since its finishes spill past it.
const perMinute = await prisma.$queryRawUnsafe(`
  WITH start AS (SELECT min("createdAt") AS at FROM "Job")
  SELECT minute, sum(submitted)::int AS submitted, sum(finished)::int AS finished
  FROM (
    SELECT floor(extract(epoch FROM "createdAt" - start.at) / 60)::int AS minute, 1 AS submitted, 0 AS finished FROM "Job", start
    UNION ALL
    SELECT floor(extract(epoch FROM "finishedAt" - start.at) / 60)::int, 0, 1 FROM "Job", start WHERE "finishedAt" IS NOT NULL
  ) counted
  GROUP BY minute ORDER BY minute`);
const lastSubmitMinute = Math.max(
  ...perMinute.filter((m) => m.submitted > 0).map((m) => m.minute),
);
const wholeMinutes = perMinute.filter((m) => m.minute < lastSubmitMinute);

await prisma.$disconnect();

// docker stats, one JSON line per container every 5 s, from load/run.sh.
const containers = {};
const stats = await readFile(new URL('stats.jsonl', dir), 'utf8').catch(
  () => '',
);

for (const line of stats.split('\n').filter(Boolean)) {
  const { Name, CPUPerc, MemUsage } = JSON.parse(line);
  const cpu = parseFloat(CPUPerc);
  const [used] = MemUsage.split(' / ');
  const mib =
    parseFloat(used) *
    ({ KiB: 1 / 1024, MiB: 1, GiB: 1024 }[used.replace(/[\d.\s]/g, '')] ?? 1);
  const entry = (containers[Name] ??= { cpuMaxPct: 0, cpuSum: 0, samples: 0, memMaxMiB: 0 });

  entry.cpuMaxPct = Math.max(entry.cpuMaxPct, cpu);
  entry.cpuSum += cpu;
  entry.samples += 1;
  entry.memMaxMiB = Math.max(entry.memMaxMiB, mib);
}

const charge = timings.find((t) => t.type === 'CHARGE');
const targets = [
  ['A2: every accepted job ended', jobs.total === accepted && jobs.terminal === accepted && jobs.unfinished === 0, `${jobs.terminal} ended of ${accepted} accepted, ${jobs.total} in the database, ${jobs.unfinished} unfinished`],
  ["A3: every charge's side effect once", effects.rows === jobs.charges && effects.jobs === effects.rows, `${effects.rows} side effects for ${jobs.charges} charges, ${effects.jobs} distinct jobs`],
  ['Each job run once', jobs.retried <= RETRIES_ALLOWED, `${jobs.retried} needed another attempt (${RETRIES_ALLOWED} allowed)`],
];

if (SCENARIO !== 'starvation') {
  targets.push(['Drain within 60 s', jobs.drain_s <= 60, `${jobs.drain_s?.toFixed(1)} s after the last submit`]);
}

// A run shorter than two minutes has no whole minute to compare.
if (SCENARIO === 'sustained' && wholeMinutes.length > 0) {
  const behind = wholeMinutes.filter(
    (m) => Math.abs(m.finished - m.submitted) > m.submitted * 0.05,
  );

  targets.push(['Keeping up, every whole minute within 5 %', behind.length === 0, `${behind.length} of ${wholeMinutes.length} minutes off`]);
}

if (SCENARIO === 'starvation') {
  targets.push(['D6a: CHARGE waits p95 ≤ 5 s', charge?.wait_p95_s <= 5, `p95 ${charge?.wait_p95_s?.toFixed(2)} s, worst ${charge?.wait_max_s?.toFixed(2)} s`]);
}

const summary = {
  run: RUN_ID,
  scenario: SCENARIO,
  accepted,
  jobs,
  effects,
  timings,
  perMinute,
  containers,
  targets: targets.map(([name, met, measured]) => ({ name, met, measured })),
};

await writeFile(new URL('summary.json', dir), JSON.stringify(summary, null, 2));

for (const [name, met, measured] of targets) {
  console.info(`${met ? 'met   ' : 'MISSED'}  ${name}: ${measured}`);
}

for (const { type, wait_p95_s, run_p95_s } of timings) {
  console.info(`${type.padEnd(8)} waits p95 ${wait_p95_s.toFixed(3)} s, runs p95 ${run_p95_s.toFixed(3)} s`);
}

for (const [name, c] of Object.entries(containers)) {
  console.info(`${name.padEnd(28)} CPU max ${c.cpuMaxPct.toFixed(0)} %, mean ${(c.cpuSum / c.samples).toFixed(0)} %, memory max ${c.memMaxMiB.toFixed(0)} MiB`);
}

process.exitCode = targets.every(([, met]) => met) ? 0 : 1;
