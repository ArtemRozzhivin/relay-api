// Starvation (TECH_SPEC §15.3, D6a): 100 slow MOCK jobs of 10 s at once, then
// CHARGE at 5 a second for a minute. With every job type in one queue, the
// charges wait behind the slow jobs; load/collect.mjs measures how long.
import exec from 'k6/execution';
import {
  charge,
  samplerScenario,
  mock,
  submit,
  summaryTrendStats,
} from './lib.js';

const SLOW = Number(__ENV.SLOW || 100);

export const options = {
  scenarios: {
    slow: {
      executor: 'per-vu-iterations',
      vus: SLOW,
      iterations: 1,
      maxDuration: '30s',
      exec: 'slow',
    },
    // Once the slow jobs are in the queue.
    fast: {
      executor: 'constant-arrival-rate',
      startTime: '5s',
      rate: 5,
      timeUnit: '1s',
      duration: __ENV.DURATION || '60s',
      preAllocatedVUs: 10,
      exec: 'fast',
    },
    sampler: samplerScenario('2m'),
  },
  thresholds: {
    submits_failed: ['rate==0'],
  },
  summaryTrendStats,
};

export function slow() {
  submit(exec.vu.idInTest - 1, mock(10_000, 10));
}

export function fast() {
  const n = exec.scenario.iterationInTest;

  submit(n, charge(n));
}

// k6 runs only what the script itself exports.
export { sample } from './lib.js';
