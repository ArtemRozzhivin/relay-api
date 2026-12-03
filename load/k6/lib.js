// What every scenario shares (TECH_SPEC §15.3): the seeded accounts, the
// submit, the job mix, and the sample of the queue's depth and the pools.
import http from 'k6/http';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { Counter, Rate, Trend } from 'k6/metrics';

const RELAY_URL = __ENV.RELAY_URL;
const RELAY_METRICS_URL = __ENV.RELAY_METRICS_URL;
const RELAY_WORKER_METRICS_URLS = (__ENV.RELAY_WORKER_METRICS_URLS || '')
  .split(' ')
  .filter(Boolean);

// Each run's keys start with its own id: a key a previous run used, with
// another body, would be refused as a reuse.
const RUN_ID = __ENV.RUN_ID || `${Date.now()}`;

const keys = new SharedArray('accounts', () =>
  JSON.parse(open('/load/results/accounts.json')),
);

const accepted = new Counter('submits_accepted');
const failed = new Rate('submits_failed');
const waiting = new Trend('queue_waiting');
// Each process's database pool: connections a query holds, and queries
// waiting because none is free. For the workers, the busier of the two.
const apiPoolBusy = new Trend('api_pool_busy');
const apiPoolWaiting = new Trend('api_pool_waiting');
const workersPoolBusy = new Trend('workers_pool_busy');
const workersPoolWaiting = new Trend('workers_pool_waiting');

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

// The sum of the samples of `name` whose labels include `labels`, from
// Prometheus's text format: `name{a="1",b="2"} 42`.
const total = (body, name, labels = {}) => {
  let sum = 0;

  for (const line of body.split('\n')) {
    const match = line.match(/^(\w+)(?:\{(.*)\})? (\S+)$/);

    if (
      match?.[1] === name &&
      Object.entries(labels).every(([key, value]) =>
        (match[2] ?? '').includes(`${key}="${value}"`),
      )
    ) {
      sum += Number(match[3]);
    }
  }

  return sum;
};

// A process that does not answer, like the killed worker, gives no reading
// rather than a zero.
const scrape = (url) => {
  const response = http.get(url, { tags: { name: 'metrics' }, timeout: '2s' });

  return response.status === 200 ? String(response.body) : undefined;
};

const busy = (body) =>
  total(body, 'relay_db_pool_connections', { state: 'busy' });

/**
 * Reads the box from its metrics: how many jobs wait — committed but not yet
 * running, whether still in the outbox or in the queue, delayed retries
 * included — and each process's database pool. A reading at an instant: a
 * pool that waits only between two of them is missed, one that binds is not.
 */
export function sample() {
  const api = scrape(RELAY_METRICS_URL);

  if (api !== undefined) {
    waiting.add(
      ['outbox', 'waiting', 'prioritized', 'delayed'].reduce(
        (sum, state) =>
          sum + total(api, 'relay_queue_depth', { queue: 'relay-jobs', state }),
        0,
      ),
    );
    apiPoolBusy.add(busy(api));
    apiPoolWaiting.add(total(api, 'relay_db_pool_waiting'));
  }

  const workers = RELAY_WORKER_METRICS_URLS.map(scrape).filter(
    (body) => body !== undefined,
  );

  if (workers.length > 0) {
    workersPoolBusy.add(Math.max(...workers.map(busy)));
    workersPoolWaiting.add(
      Math.max(...workers.map((body) => total(body, 'relay_db_pool_waiting'))),
    );
  }
}

/** One sample every 5 s, for as long as the load runs. */
export const samplerScenario = (duration) => ({
  executor: 'constant-arrival-rate',
  rate: 1,
  timeUnit: '5s',
  duration,
  preAllocatedVUs: 1,
  exec: 'sample',
});

export const summaryTrendStats = ['avg', 'med', 'p(95)', 'p(99)', 'max'];
