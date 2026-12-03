// Burst (TECH_SPEC §15.3): 2 000 submits, unpaced, from 100 virtual users,
// each its own account. How fast the API takes them, and how the queue
// absorbs and drains what the workers cannot run at once.
import exec from 'k6/execution';
import {
  samplerScenario,
  mixed,
  submit,
  summaryTrendStats,
} from './lib.js';

const USERS = 100;
const PER_USER = Number(__ENV.PER_USER || 20);

export const options = {
  scenarios: {
    submits: {
      executor: 'per-vu-iterations',
      vus: USERS,
      iterations: PER_USER,
      maxDuration: '2m',
      exec: 'submits',
    },
    // Past the last submit too: the depth after a burst is how it drains.
    sampler: samplerScenario('90s'),
  },
  thresholds: {
    'http_req_duration{name:submit}': ['p(95)<=500'],
    submits_failed: ['rate==0'],
  },
  summaryTrendStats,
};

// Twenty from one account in a few seconds stays under its 60 a minute.
export function submits() {
  submit(exec.vu.idInTest - 1, mixed(exec.scenario.iterationInTest));
}

// k6 runs only what the script itself exports.
export { sample } from './lib.js';
