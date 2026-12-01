// Sustained (TECH_SPEC §15.3): 50 submits a second for 10 minutes, the mixed
// profile, spread over every account. Also the load of the kill scenario
// (A9), where load/run.sh kills a worker in the middle of it.
import exec from 'k6/execution';
import {
  samplerScenario,
  mixed,
  submit,
  summaryTrendStats,
} from './lib.js';

// Overridable for a short trial of the tooling; the targets are for these
// defaults.
const RATE = Number(__ENV.RATE || 50);
const DURATION = __ENV.DURATION || '10m';

export const options = {
  scenarios: {
    submits: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      // A second's worth ready from the start: a VU added mid-run takes long
      // enough to set up that submits are dropped meanwhile, which reads as
      // the box failing when it is k6 (10.5b: 3 dropped at 200 a second,
      // with 50 ready, while every target on the box held).
      preAllocatedVUs: Math.max(50, RATE),
      maxVUs: Math.max(200, RATE * 4),
      exec: 'submits',
    },
    sampler: samplerScenario(DURATION),
  },
  // The targets k6 can see. A missed one fails the run.
  thresholds: {
    'http_req_duration{name:submit}': ['p(95)<=100', 'p(99)<=250'],
    submits_failed: ['rate==0'],
    queue_waiting: ['max<=200'],
    // A submit k6 could not start in time: the load was lighter than claimed.
    dropped_iterations: ['count==0'],
  },
  summaryTrendStats,
};

// Accounts in turn: load/run.sh seeds two for every submit a second, so each
// sends one every two seconds, half its rate limit, at any rate.
export function submits() {
  const n = exec.scenario.iterationInTest;

  submit(n, mixed(n));
}

// k6 runs only what the script itself exports.
export { sample } from './lib.js';
