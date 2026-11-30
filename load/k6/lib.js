// What every scenario shares (TECH_SPEC §15.3): the seeded accounts, the
// submit, the job mix, and the queue-depth sample.
import http from 'k6/http';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { Counter, Rate, Trend } from 'k6/metrics';

const RELAY_URL = __ENV.RELAY_URL;
const RELAY_METRICS_URL = __ENV.RELAY_METRICS_URL;

// Each run's keys start with its own id: a key a previous run used, with
// another body, would be refused as a reuse.
const RUN_ID = __ENV.RUN_ID || `${Date.now()}`;

const keys = new SharedArray('accounts', () =>
  JSON.parse(open('/load/results/accounts.json')),
);

const accepted = new Counter('submits_accepted');
const failed = new Rate('submits_failed');
const waiting = new Trend('queue_waiting');

/**
 * Submits one job as the given account. Anything but a 202 counts as a
 * failed submit: under these rates no account reaches its limit, so even a
 * 429 means the run did not measure what it claims.
 */
export function submit(account, job) {
  const response = http.post(`${RELAY_URL}/jobs`, JSON.stringify(job), {
    headers: {
      Authorization: `Bearer ${keys[account % keys.length]}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `${RUN_ID}-${exec.scenario.name}-${exec.scenario.iterationInTest}`,
    },
    tags: { name: 'submit', type: job.type },
  });
  const ok = response.status === 202;

  failed.add(!ok);

  if (ok) {
    accepted.add(1);
  } else {
    console.warn(`submit refused: ${response.status} ${response.body}`);
  }
}

export const mock = (durationMs = 100, steps = 2) => ({
  type: 'MOCK',
  payload: { durationMs, steps },
});

export const charge = (n) => ({
  type: 'CHARGE',
  payload: { amountCents: 100, reference: `load-${n}`, delayMs: 50 },
});

/** The sustained mix: four `MOCK` to one `CHARGE`, 80 % and 20 %. */
export const mixed = (n) => (n % 5 === 4 ? charge(n) : mock());

/**
 * Records how many jobs wait: committed but not yet running, whether still in
 * the outbox or in the queue, delayed retries included.
 */
export function sampleDepth() {
  const response = http.get(RELAY_METRICS_URL, { tags: { name: 'metrics' } });
  let sum = 0;

  for (const line of String(response.body).split('\n')) {
    const match = line.match(
      /^relay_queue_depth\{queue="relay-jobs",state="(outbox|waiting|prioritized|delayed)"[^}]*\} (\d+)/,
    );

    if (match) {
      sum += Number(match[2]);
    }
  }

  waiting.add(sum);
}

/** One sample every 5 s, for as long as the load runs. */
export const depthScenario = (duration) => ({
  executor: 'constant-arrival-rate',
  rate: 1,
  timeUnit: '5s',
  duration,
  preAllocatedVUs: 1,
  exec: 'depth',
});

export const summaryTrendStats = ['avg', 'med', 'p(95)', 'p(99)', 'max'];
