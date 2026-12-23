// Constant-rate authorization (ADR 0014): POST /authorizations at a fixed arrival rate for a fixed time, each purchase
// with a new Idempotency-Key, on the funded pool of lib/pool.js. A short warm-up at the same rate runs first as its own
// scenario; the thresholds only look at the measured scenario (`authorize`).
import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { authorizationApiUrl } from './lib/config.js';
import { currency, phaseIterations, pickFromPool, poolSizing, setupPool } from './lib/pool.js';
import { summaryFor } from './lib/summary.js';

// RATE, DURATION, WARMUP, AMOUNT, POOL_CARDS and POOL_MERCHANTS: see lib/pool.js. The pool covers warm-up + duration.
const sizing = poolSizing({ rate: 50, duration: '2m', warmup: '15s' });

if (!Number.isInteger(sizing.rate)) {
  throw new Error(`RATE must be a whole number of purchases per second, got ${sizing.rate}.`);
}

// VUs kept ready (VUS) and the most k6 may start (MAX_VUS) to hold the rate when responses slow down.
const preAllocatedVUs = wholeNumber('VUS', Math.max(10, sizing.rate));
const maxVUs = wholeNumber('MAX_VUS', preAllocatedVUs * 4);

// Iterations of the warm-up, so the measured scenario carries on the round-robin of the pool after them: +1 because
// k6 starts one more iteration than rate x duration, and erring high is safe (low would give the card of the last
// warm-up iteration a second purchase at the boundary). 0 without a warm-up.
const warmupIterations = phaseIterations(sizing.rate, sizing.warmupSeconds);

// Known decline reasons (DeclineReasons in the Authorization API), each shown on its own line in the summary.
const declineReasons = ['card_blocked', 'currency_mismatch', 'insufficient_funds'];

// Outcomes of the measured phase.
const approved = new Counter('authorizations_approved');
const declined = new Counter('authorizations_declined');
const ledgerUnavailable = new Counter('ledger_unavailable');
const concurrencyConflict = new Counter('concurrency_conflict');

const scenarios = {
  authorize: {
    executor: 'constant-arrival-rate',
    rate: sizing.rate,
    timeUnit: '1s',
    duration: `${sizing.durationSeconds}s`,
    startTime: `${sizing.warmupSeconds}s`,
    preAllocatedVUs,
    maxVUs,
  },
};
if (sizing.warmupSeconds > 0) {
  scenarios.warmup = { ...scenarios.authorize, duration: `${sizing.warmupSeconds}s`, startTime: '0s' };
}

// The built-in metrics are filtered by {scenario:authorize} and the custom counters only count the measured phase, so
// neither the setup nor the warm-up counts. The `count>=0` thresholds never fail: they only make k6 report those
// sub-metrics in the summary.
export const options = {
  scenarios,
  // The setup creates and funds rate x 20 cards: measured at ~21 s for 1000 cards (50/s, Debug), so 0.1 s a card
  // leaves about 5x headroom. K6_SETUP_TIMEOUT overrides it.
  setupTimeout: `${Math.max(60, Math.ceil(sizing.cards * 0.1))}s`,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    'http_req_duration{scenario:authorize}': ['p(95)<250', 'p(99)<500'],
    'http_req_failed{scenario:authorize}': ['rate<0.01'],
    'checks{scenario:authorize}': ['rate>0.99'],
    'http_reqs{scenario:authorize}': ['count>=0'],
    'iterations{scenario:authorize}': ['count>=0'],
    'dropped_iterations{scenario:authorize}': ['count>=0'],
    ...Object.fromEntries(declineReasons.map((reason) => [`authorizations_declined{reason:${reason}}`, ['count>=0']])),
  },
};

const jsonHeaders = { 'Content-Type': 'application/json' };

export function setup() {
  return setupPool(sizing);
}

export default function (pool) {
  const measured = exec.scenario.name === 'authorize';
  const { card, merchantAccountId } = pickFromPool(pool, measured ? warmupIterations : 0);

  const response = http.post(
    `${authorizationApiUrl}/authorizations`,
    JSON.stringify({ cardId: card.id, merchantAccountId, amount: pool.sizing.amount, currency }),
    { headers: { ...jsonHeaders, 'Idempotency-Key': crypto.randomUUID() }, tags: { name: 'POST /authorizations' } },
  );

  const body = response.status === 201 ? response.json() : null;
  check(response, {
    'authorize: status 201': (r) => r.status === 201,
    'authorize: approved': () => body !== null && body.status === 'approved',
    'authorize: no decline reason': () => body !== null && body.declineReason === null,
  });

  if (!measured) {
    return;
  }
  if (body !== null && body.status === 'approved') {
    approved.add(1);
  } else if (body !== null && body.status === 'declined') {
    declined.add(1, { reason: String(body.declineReason) });
  } else if (response.status === 503 && errorCode(response) === 'ledger_unavailable') {
    ledgerUnavailable.add(1);
  } else if (response.status === 409 && errorCode(response) === 'concurrency_conflict') {
    concurrencyConflict.add(1);
  }
}

export const handleSummary = summaryFor('authorize', report);

// Short report of the measured phase, after k6's own summary.
function report(data) {
  const metric = (name) => data.metrics[name]?.values ?? {};
  const count = (name) => metric(name).count ?? 0;
  const ms = (value) => (value === undefined ? 'n/a' : `${value.toFixed(1)} ms`);

  const duration = metric('http_req_duration{scenario:authorize}');
  const iterations = count('iterations{scenario:authorize}');
  const setupMs = metric('pool_setup_duration').max;
  const lines = [
    'Authorization (measured phase, without setup and warm-up)',
    `  target:      ${sizing.rate}/s for ${sizing.durationSeconds}s (warm-up ${sizing.warmupSeconds}s), ` +
      `${sizing.cards} cards, ${sizing.merchants} merchants`,
    `  achieved:    ${(iterations / sizing.durationSeconds).toFixed(2)}/s (${iterations} iterations, ` +
      `${count('dropped_iterations{scenario:authorize}')} dropped)`,
    `  latency:     p50 ${ms(duration.med)}, p95 ${ms(duration['p(95)'])}, p99 ${ms(duration['p(99)'])}, ` +
      `max ${ms(duration.max)}`,
    `  failed:      ${((metric('http_req_failed{scenario:authorize}').rate ?? 0) * 100).toFixed(2)}% of requests, ` +
      `checks ${((metric('checks{scenario:authorize}').rate ?? 0) * 100).toFixed(2)}% passed`,
    `  approved:    ${count('authorizations_approved')}`,
    `  declined:    ${count('authorizations_declined')} ` +
      `(${declineReasons.map((reason) => `${reason} ${count(`authorizations_declined{reason:${reason}}`)}`).join(', ')})`,
    `  503 ledger_unavailable:   ${count('ledger_unavailable')}`,
    `  409 concurrency_conflict: ${count('concurrency_conflict')}`,
    `  pool setup:  ${setupMs === undefined ? 'n/a' : `${(setupMs / 1000).toFixed(1)}s`}`,
  ];
  return lines.join('\n');
}

function errorCode(response) {
  try {
    return response.json('code');
  } catch (error) {
    return null;
  }
}

function wholeNumber(name, fallback) {
  const value = __ENV[name] === undefined ? fallback : Number(__ENV[name]);
  if (!(value > 0) || !Number.isInteger(value)) {
    throw new Error(`${name} must be a positive whole number, got ${__ENV[name] ?? fallback}.`);
  }
  return value;
}
