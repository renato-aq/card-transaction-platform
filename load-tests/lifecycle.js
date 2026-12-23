// Full cycle (ADR 0014): each iteration authorizes a purchase, waits a short pause and then captures or voids it, so the
// Ledger's holds are placed and closed under load (ADR 0007) and the outbox writes two events per purchase (ADR 0010).
// Cycles start at a constant arrival rate on the funded pool of lib/pool.js. A warm-up at the same rate runs first as
// its own scenario; the thresholds only look at the measured scenario (`lifecycle`). The teardown reads the balance of
// a sample of merchants, which the summary compares with the captures made for them.
import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { Counter, Gauge } from 'k6/metrics';
import { authorizationApiUrl, ledgerApiUrl } from './lib/config.js';
import {
  currency,
  errorCode,
  parseDuration,
  phaseIterations,
  pickFromPool,
  poolSizing,
  positiveInteger,
  setupPool,
} from './lib/pool.js';
import { summaryFor } from './lib/summary.js';

// RATE (cycles/s), DURATION, WARMUP, AMOUNT, POOL_CARDS and POOL_MERCHANTS: see lib/pool.js. Each cycle is one
// purchase, so the pool's sizing (3 purchases per card per minute) holds; a capture or void is not a new purchase.
const sizing = poolSizing({ rate: 20, duration: '2m', warmup: '15s' });

if (!Number.isInteger(sizing.rate)) {
  throw new Error(`RATE must be a whole number of cycles per second, got ${sizing.rate}.`);
}

// Pause between the authorization and its capture or void.
const pauseSeconds = parseDuration('PAUSE', __ENV.PAUSE ?? '0.5s');

// Share of the cycles that end in a void; the rest are captured.
const voidRatio = ratio('VOID_RATIO', 0.2);

// Merchants whose balance the teardown checks: the first BALANCE_SAMPLE of the pool.
const balanceSample = Math.min(sizing.merchants, positiveInteger('BALANCE_SAMPLE', Math.min(sizing.merchants, 5)));
const sampledMerchants = Array.from({ length: balanceSample }, (_, index) => index);

// An iteration lasts about the pause plus two responses, so it takes rate x (pause + 1 s) VUs to hold the rate.
const preAllocatedVUs = positiveInteger('VUS', Math.max(10, Math.ceil(sizing.rate * (pauseSeconds + 1))));
const maxVUs = positiveInteger('MAX_VUS', preAllocatedVUs * 4);

// Iterations of the warm-up, so the measured scenario carries on the round-robin of the pool (see authorize.js).
const warmupIterations = phaseIterations(sizing.rate, sizing.warmupSeconds);

const steps = ['authorize', 'capture', 'void'];

// Outcomes of the measured phase.
const approved = new Counter('authorizations_approved');
const declined = new Counter('authorizations_declined');
const captured = new Counter('cycles_captured');
const voided = new Counter('cycles_voided');
const holdNotPending = new Counter('hold_not_pending');
const concurrencyConflict = new Counter('concurrency_conflict');
const ledgerUnavailable = new Counter('ledger_unavailable');

// Bookkeeping of every phase (warm-up included), for the checks after the run, tagged with the merchant's index:
// captures that moved money for sure (200 captured), and captures whose outcome is unknown (no response, a 5xx or a
// timeout: the Ledger may have captured the hold after the Authorization gave up, ADR 0009).
const merchantCaptures = new Counter('merchant_captures');
const merchantCapturesUnknown = new Counter('merchant_captures_unknown');
// Events this run should have put on the `authorizations` topic: one per recorded decision (201) and one per completed
// cycle (200).
const eventsExpected = new Counter('authorization_events_expected');
// Balance of each sampled merchant, read in the teardown, and whether it was read (an unset gauge also reports 0).
const merchantBalance = new Gauge('merchant_balance');
const merchantBalanceReads = new Counter('merchant_balance_reads');
// Signed difference, in integer cents, between the confirmed captures of each sampled merchant and its balance: every
// 200 captured adds AMOUNT in cents, the teardown subtracts the balance read in cents. Its `count==0` threshold makes a
// mismatch fail the run (exit 99). A balance that could not be read adds 1 cent instead, so the difference cannot be
// zero. Captures of unknown outcome add nothing: if the Ledger did capture them, the difference is negative and the
// threshold fails (the summary marks the merchant inconclusive).
const merchantBalanceDiff = new Counter('merchant_balance_diff');
const amountCents = Math.round(sizing.amount * 100);

const scenarios = {
  lifecycle: {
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
  scenarios.warmup = { ...scenarios.lifecycle, duration: `${sizing.warmupSeconds}s`, startTime: '0s' };
}

// The thresholds are per step of the measured phase. The `count>=0` and `value>=0` thresholds never fail: they only
// make k6 report those sub-metrics in the summary (and to handleSummary).
const visible = (names) => Object.fromEntries(names.map((name) => [name, ['count>=0']]));
const thresholds = {
  ...Object.fromEntries(
    steps.flatMap((step) => [
      [`http_req_duration{scenario:lifecycle,step:${step}}`, ['p(95)<250', 'p(99)<500']],
      [`http_req_failed{scenario:lifecycle,step:${step}}`, ['rate<0.01']],
    ]),
  ),
  ...visible([
    'http_reqs{scenario:lifecycle}',
    'iterations{scenario:lifecycle}',
    'dropped_iterations{scenario:lifecycle}',
    ...steps.map((step) => `concurrency_conflict{step:${step}}`),
    ...steps.map((step) => `ledger_unavailable{step:${step}}`),
    ...sampledMerchants.map((index) => `merchant_captures{merchant:${index}}`),
    ...sampledMerchants.map((index) => `merchant_captures_unknown{merchant:${index}}`),
    ...sampledMerchants.map((index) => `merchant_balance_reads{merchant:${index}}`),
  ]),
  ...Object.fromEntries(sampledMerchants.map((index) => [`merchant_balance{merchant:${index}}`, ['value>=0']])),
  ...Object.fromEntries(sampledMerchants.map((index) => [`merchant_balance_diff{merchant:${index}}`, ['count==0']])),
  'checks{scenario:lifecycle}': ['rate>=0'],
};

export const options = {
  scenarios,
  // Same budget as authorize.js: 0.1 s a card, at least 60 s. K6_SETUP_TIMEOUT overrides it.
  setupTimeout: `${Math.max(60, Math.ceil(sizing.cards * 0.1))}s`,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  thresholds,
};

const jsonHeaders = { 'Content-Type': 'application/json' };

export function setup() {
  return setupPool(sizing);
}

export default function (pool) {
  const measured = exec.scenario.name === 'lifecycle';
  const { card, merchantAccountId, iteration, merchantIndex } = pickFromPool(pool, measured ? warmupIterations : 0);

  const authorization = http.post(
    `${authorizationApiUrl}/authorizations`,
    JSON.stringify({ cardId: card.id, merchantAccountId, amount: pool.sizing.amount, currency }),
    {
      headers: { ...jsonHeaders, 'Idempotency-Key': crypto.randomUUID() },
      tags: { name: 'POST /authorizations', step: 'authorize' },
    },
  );

  const body = authorization.status === 201 ? authorization.json() : null;
  check(authorization, {
    'authorize: status 201': (r) => r.status === 201,
    'authorize: approved': () => body !== null && body.status === 'approved',
  });
  if (body !== null) {
    eventsExpected.add(1);
  }
  if (measured) {
    countAuthorization(authorization, body);
  }
  if (body === null || body.status !== 'approved') {
    return;
  }

  sleep(pauseSeconds);

  const step = voidsAt(iteration) ? 'void' : 'capture';
  const expected = step === 'void' ? 'voided' : 'captured';
  const closing = http.post(`${authorizationApiUrl}/authorizations/${body.id}/${step}`, null, {
    tags: { name: `POST /authorizations/{id}/${step}`, step },
  });

  const closed = closing.status === 200 ? closing.json() : null;
  check(closing, {
    [`${step}: status 200`]: (r) => r.status === 200,
    [`${step}: status ${expected}`]: () => closed !== null && closed.status === expected,
  });

  const code = closing.status >= 400 ? errorCode(closing) : null;
  if (closed !== null) {
    eventsExpected.add(1);
  }
  if (step === 'capture') {
    const merchant = String(merchantIndex);
    if (closed !== null && closed.status === 'captured') {
      merchantCaptures.add(1, { merchant });
      if (merchantIndex < balanceSample) {
        merchantBalanceDiff.add(amountCents, { merchant });
      }
    } else if (closing.status === 0 || closing.status >= 500) {
      merchantCapturesUnknown.add(1, { merchant });
    }
  }
  if (measured) {
    countClosing(step, closing, closed, code);
  }
}

// Reads the balance of the sampled merchants once every cycle is over; the summary compares them with the captures,
// and merchant_balance_diff's threshold fails the run on a mismatch.
export function teardown(pool) {
  for (const index of sampledMerchants) {
    const response = http.get(`${ledgerApiUrl}/accounts/${pool.merchantAccountIds[index]}/balance`, {
      tags: { name: 'GET /accounts/{id}/balance', phase: 'teardown' },
    });
    const merchant = String(index);
    if (response.status !== 200) {
      console.error(`Balance of merchant ${index} not read: ${response.status} ${response.body}`);
      merchantBalanceDiff.add(1, { merchant });
      continue;
    }
    const balance = response.json('balance.amount');
    merchantBalance.add(balance, { merchant });
    merchantBalanceReads.add(1, { merchant });
    merchantBalanceDiff.add(-Math.round(balance * 100), { merchant });
  }
}

function countAuthorization(response, body) {
  if (body !== null && body.status === 'approved') {
    approved.add(1);
  } else if (body !== null) {
    declined.add(1, { reason: String(body.declineReason) });
  } else {
    countError('authorize', response, errorCode(response));
  }
}

function countClosing(step, response, closed, code) {
  if (closed !== null && closed.status === 'captured') {
    captured.add(1);
  } else if (closed !== null && closed.status === 'voided') {
    voided.add(1);
  } else {
    countError(step, response, code);
  }
}

function countError(step, response, code) {
  if (code === 'hold_not_pending') {
    holdNotPending.add(1, { step });
  } else if (response.status === 409 && code === 'concurrency_conflict') {
    concurrencyConflict.add(1, { step });
  } else if (response.status === 503 && code === 'ledger_unavailable') {
    ledgerUnavailable.add(1, { step });
  }
}

// Whether the cycle of global iteration `iteration` ends in a void. The fractional parts of iteration x golden ratio
// spread evenly over [0, 1) (a Weyl sequence), also within the iterations of each merchant (every merchants-th one), so
// about VOID_RATIO of the cycles of every merchant are voids, deterministically and without a pattern that would make
// some merchants void every time (as `iteration % 5 == 0` would with 10 merchants).
function voidsAt(iteration) {
  const golden = (Math.sqrt(5) - 1) / 2;
  return (iteration * golden) % 1 < voidRatio;
}

const baseSummary = summaryFor('lifecycle', report);

export function handleSummary(data) {
  // Kept in the JSON file too, under `balance_check`.
  data.balance_check = balanceCheck(data);
  return baseSummary(data);
}

// For every sampled merchant: its balance should be the captures confirmed for it times the amount. A capture with an
// unknown outcome may or may not have moved money, so with any of them the merchant's check is inconclusive, and only
// passes if the balance is within the range they allow.
function balanceCheck(data) {
  const count = (name) => data.metrics[name]?.values?.count ?? 0;
  const merchants = sampledMerchants.map((index) => {
    const read = count(`merchant_balance_reads{merchant:${index}}`) > 0;
    const balance = data.metrics[`merchant_balance{merchant:${index}}`]?.values?.value;
    const captures = count(`merchant_captures{merchant:${index}}`);
    const unknown = count(`merchant_captures_unknown{merchant:${index}}`);
    const expected = round2(captures * sizing.amount);
    let result;
    if (!read) {
      result = 'not read';
    } else if (unknown === 0) {
      result = round2(balance) === expected ? 'match' : 'MISMATCH';
    } else {
      const within = balance >= expected && balance <= round2((captures + unknown) * sizing.amount);
      result = within ? 'inconclusive (within range)' : 'MISMATCH';
    }
    return { merchant: index, balance: read ? round2(balance) : null, captures, unknown, expected, result };
  });
  const passed = merchants.every((merchant) => merchant.result === 'match');
  return { passed, merchants };
}

// Short report of the measured phase, after k6's own summary.
function report(data) {
  const metric = (name) => data.metrics[name]?.values ?? {};
  const count = (name) => metric(name).count ?? 0;
  const ms = (value) => (value === undefined ? 'n/a' : `${value.toFixed(1)} ms`);
  const percent = (part, whole) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : 'n/a');

  const iterations = count('iterations{scenario:lifecycle}');
  const captures = count('cycles_captured');
  const voids = count('cycles_voided');
  const setupMs = metric('pool_setup_duration').max;
  const stepLine = (step) => {
    const duration = metric(`http_req_duration{scenario:lifecycle,step:${step}}`);
    const failed = metric(`http_req_failed{scenario:lifecycle,step:${step}}`);
    return (
      `  ${step.padEnd(9)} p50 ${ms(duration.med)}, p95 ${ms(duration['p(95)'])}, p99 ${ms(duration['p(99)'])}, ` +
      `max ${ms(duration.max)}; ${((failed.rate ?? 0) * 100).toFixed(2)}% failed ` +
      `(${(failed.passes ?? 0) + (failed.fails ?? 0)} requests)`
    );
  };

  const check = data.balance_check;
  const lines = [
    'Full cycle (measured phase, without setup and warm-up)',
    `  target:      ${sizing.rate} cycles/s for ${sizing.durationSeconds}s (warm-up ${sizing.warmupSeconds}s), ` +
      `pause ${pauseSeconds}s, ${(voidRatio * 100).toFixed(0)}% voids, ${sizing.cards} cards, ` +
      `${sizing.merchants} merchants`,
    `  achieved:    ${(iterations / sizing.durationSeconds).toFixed(2)} cycles/s (${iterations} iterations, ` +
      `${count('dropped_iterations{scenario:lifecycle}')} dropped)`,
    'Latency and failures per step',
    ...steps.map(stepLine),
    'Outcomes',
    `  authorized:  ${count('authorizations_approved')} approved, ${count('authorizations_declined')} declined`,
    `  closed:      ${captures} captured (${percent(captures, captures + voids)}), ` +
      `${voids} voided (${percent(voids, captures + voids)})`,
    `  hold_not_pending:         ${count('hold_not_pending')}`,
    `  409 concurrency_conflict: ${count('concurrency_conflict')} ` +
      `(${steps.map((step) => `${step} ${count(`concurrency_conflict{step:${step}}`)}`).join(', ')})`,
    `  503 ledger_unavailable:   ${count('ledger_unavailable')} ` +
      `(${steps.map((step) => `${step} ${count(`ledger_unavailable{step:${step}}`)}`).join(', ')})`,
    `  checks:      ${((metric('checks{scenario:lifecycle}').rate ?? 0) * 100).toFixed(2)}% passed`,
    `Balance check of ${sampledMerchants.length} merchants (all phases): ${check.passed ? 'PASSED' : 'NOT PASSED'}`,
    ...check.merchants.map(
      (merchant) =>
        `  merchant ${merchant.merchant}: balance ${merchant.balance ?? 'n/a'}, ${merchant.captures} captures x ` +
        `${sizing.amount} = ${merchant.expected}` +
        (merchant.unknown > 0 ? `, ${merchant.unknown} with unknown outcome` : '') +
        ` -> ${merchant.result}`,
    ),
    `Events expected on the authorizations topic (all phases): ${count('authorization_events_expected')}`,
    `  pool setup:  ${setupMs === undefined ? 'n/a' : `${(setupMs / 1000).toFixed(1)}s`}`,
  ];
  return lines.join('\n');
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function ratio(name, fallback) {
  const value = __ENV[name] === undefined ? fallback : Number(__ENV[name]);
  if (!(value >= 0 && value <= 1)) {
    throw new Error(`${name} must be a number from 0 to 1, got ${__ENV[name] ?? fallback}.`);
  }
  return value;
}
