// Stress (ADR 0014): POST /authorizations in a staircase of arrival rates (`ramping-arrival-rate`), each stage held long
// enough to settle, to find up to which rate the authorization stays within the thresholds and how it fails past it:
// latency, 503 ledger_unavailable (ADR 0009) or 409 concurrency_conflict (ADR 0006). Every request carries the tag of
// its stage, and the summary judges each stage against the thresholds instead of failing the run: crossing them is the
// point of the scenario.
import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { Counter, Gauge, Rate, Trend } from 'k6/metrics';
import { authorizationApiUrl } from './lib/config.js';
import {
  currency,
  errorCode,
  parseDuration,
  phaseIterations,
  poolSizing,
  positiveInteger,
  purchasesPerCardPerMinute,
  setupPool,
} from './lib/pool.js';
import { summaryFor } from './lib/summary.js';

// Rates of the stages (STAGES, purchases/s, ascending) and how long each one is held (STAGE_DURATION).
const rates = stageRates(__ENV.STAGES ?? '25,50,100,200,400');
const maxRate = rates[rates.length - 1];
const stageSeconds = parseDuration('STAGE_DURATION', __ENV.STAGE_DURATION ?? '60s');
if (!(stageSeconds > 0)) {
  throw new Error(`STAGE_DURATION must be longer than zero, got ${__ENV.STAGE_DURATION}.`);
}

// Warm-up at the first stage's rate before the first stage (WARMUP, 0s for none), tagged stage:warmup.
const warmupSeconds = parseDuration('WARMUP', __ENV.WARMUP ?? '10s');

// Requests that get no answer in REQUEST_TIMEOUT count as timeouts, so a saturated platform frees the VUs.
const requestTimeoutSeconds = parseDuration('REQUEST_TIMEOUT', __ENV.REQUEST_TIMEOUT ?? '10s');

// After the last stage the teardown sends one POST /cards at a time (Authorization -> Ledger) until RECOVERY_PROBES in a
// row answer 201, for at most RECOVERY_TIMEOUT. The stress leaves the Ledger client's circuit breaker open, and while
// it is half-open it lets one trial request through and rejects the others with 503 ledger_unavailable (ADR 0009).
const recoveryProbes = positiveInteger('RECOVERY_PROBES', 3);
const recoveryTimeoutSeconds = parseDuration('RECOVERY_TIMEOUT', __ENV.RECOVERY_TIMEOUT ?? '2m');

// The pool is sized for the top stage: maxRate x 60 / 3 cards, so a card gets at most 3 purchases a minute at any stage,
// and the balance covers every purchase of the run. RATE and DURATION do not apply here.
const sizing = poolSizing({
  rate: maxRate,
  cards: Math.ceil((maxRate * 60) / purchasesPerCardPerMinute),
  purchases:
    phaseIterations(rates[0], warmupSeconds) + rates.reduce((sum, rate) => sum + phaseIterations(rate, stageSeconds), 0),
});

// VUs kept ready (VUS) and the most k6 may start (MAX_VUS). The default MAX_VUS covers the top rate with every request
// waiting the whole timeout (Little's law), so the VUs never cap the rate. VUS covers the top rate at 5 s a request:
// k6 drops iterations while it initializes VUs it did not preallocate. ~2000 VUs took ~2.4 GB in k6.
const preAllocatedVUs = positiveInteger('VUS', maxRate * 5);
const maxVUs = positiveInteger('MAX_VUS', Math.max(preAllocatedVUs, Math.ceil(maxRate * requestTimeoutSeconds)));

// The thresholds that each stage is judged against (those of authorize.js).
const limits = { p95: 250, p99: 500, failed: 0.01 };

// Stage tags are zero-padded to sort as numbers: stage:025 ... stage:400.
const width = String(maxRate).length;
const stageTag = (rate) => String(rate).padStart(width, '0');
const stageTags = rates.map(stageTag);

// Outcomes, tagged with the stage through the VU's tags.
const started = new Counter('stress_iterations_started');
const activeVUs = new Gauge('stress_active_vus');
const approved = new Counter('authorizations_approved');
const declined = new Counter('authorizations_declined');
const ledgerUnavailable = new Counter('ledger_unavailable');
const concurrencyConflict = new Counter('concurrency_conflict');
const timeouts = new Counter('request_timeouts');
const serverErrors = new Counter('server_errors');
const otherErrors = new Counter('other_errors');
const recovered = new Rate('platform_recovered');
const recoveryDuration = new Trend('recovery_duration', true);
const recoveryFailures = new Counter('recovery_probes_failed');

// Staircase: the warm-up, then each stage held for STAGE_DURATION, with a jump of 0 s between stages.
const stages = [];
if (warmupSeconds > 0) {
  stages.push({ target: rates[0], duration: `${warmupSeconds}s` });
}
rates.forEach((rate, index) => {
  if (index > 0) {
    stages.push({ target: rate, duration: '0s' });
  }
  stages.push({ target: rate, duration: `${stageSeconds}s` });
});

// Never-failing thresholds (`>=0`) only make k6 report the per-stage sub-metrics; the stages are judged in the report.
// Two real thresholds fail the run: no request sent at all (a broken script), and a platform that did not recover.
const visible = (metric, check) => Object.fromEntries(stageTags.map((tag) => [`${metric}{stage:${tag}}`, [check]]));

export const options = {
  scenarios: {
    stress: {
      executor: 'ramping-arrival-rate',
      startRate: rates[0],
      timeUnit: '1s',
      stages,
      preAllocatedVUs,
      maxVUs,
      gracefulStop: `${Math.max(30, requestTimeoutSeconds + 5)}s`,
    },
  },
  teardownTimeout: `${recoveryTimeoutSeconds + requestTimeoutSeconds + 30}s`,
  // The setup creates and funds maxRate x 20 cards (8000 at 400/s): 0.1 s a card, as in authorize.js.
  setupTimeout: `${Math.max(60, Math.ceil(sizing.cards * 0.1))}s`,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    'http_reqs{scenario:stress}': ['count>0'],
    platform_recovered: ['rate==1'],
    'dropped_iterations{scenario:stress}': ['count>=0'],
    ...visible('http_req_duration', 'max>=0'),
    ...visible('http_req_failed', 'rate>=0'),
    ...visible('checks', 'rate>=0'),
    ...visible('stress_iterations_started', 'count>=0'),
    ...visible('stress_active_vus', 'value>=0'),
    ...visible('authorizations_approved', 'count>=0'),
    ...visible('authorizations_declined', 'count>=0'),
    ...visible('ledger_unavailable', 'count>=0'),
    ...visible('concurrency_conflict', 'count>=0'),
    ...visible('request_timeouts', 'count>=0'),
    ...visible('server_errors', 'count>=0'),
    ...visible('other_errors', 'count>=0'),
    ...Object.fromEntries(
      stageTags.map((tag) => [`authorizations_declined{stage:${tag},reason:card_blocked}`, ['count>=0']]),
    ),
  },
};

const jsonHeaders = { 'Content-Type': 'application/json' };

// k6 gives every VU its own copy of the setup data, and the 8000 cards of the pool at 400/s took ~4.5 MB a VU (3.7 GB
// for 800 VUs). The VUs only need the card ids, so they get them packed in one string, ~0.2 MB a VU.
export function setup() {
  return packPool(setupPool(sizing));
}

export default function (pool) {
  // Arrival-rate executors start an iteration on schedule or drop it, so the start time gives the stage.
  exec.vu.metrics.tags.stage = currentStage();
  started.add(1);
  activeVUs.add(exec.instance.vusActive);

  const { cardId, merchantAccountId } = pickFromPacked(pool);
  const response = http.post(
    `${authorizationApiUrl}/authorizations`,
    JSON.stringify({ cardId, merchantAccountId, amount: pool.amount, currency }),
    {
      headers: { ...jsonHeaders, 'Idempotency-Key': crypto.randomUUID() },
      tags: { name: 'POST /authorizations' },
      timeout: `${requestTimeoutSeconds}s`,
    },
  );

  const body = response.status === 201 ? response.json() : null;
  check(response, {
    'authorize: status 201': (r) => r.status === 201,
    'authorize: approved': () => body !== null && body.status === 'approved',
  });

  if (body !== null && body.status === 'approved') {
    approved.add(1);
  } else if (body !== null) {
    declined.add(1, { reason: String(body.declineReason) });
  } else if (response.status === 503 && errorCode(response) === 'ledger_unavailable') {
    ledgerUnavailable.add(1);
  } else if (response.status === 409 && errorCode(response) === 'concurrency_conflict') {
    concurrencyConflict.add(1);
  } else if (response.status === 0 && response.error_code === 1050) {
    timeouts.add(1);
  } else if (response.status >= 500) {
    serverErrors.add(1);
  } else {
    otherErrors.add(1);
  }
}

// Waits until the platform answers again after the stress and records how long it took (recovery_duration). A platform
// that does not recover within RECOVERY_TIMEOUT fails the platform_recovered threshold, one of the two that fail the run
// (the other is http_reqs{scenario:stress} count>0, no request sent at all).
export function teardown() {
  const startedAt = Date.now();
  const deadline = startedAt + recoveryTimeoutSeconds * 1000;
  const params = {
    headers: jsonHeaders,
    tags: { name: 'POST /cards', phase: 'recovery' },
    timeout: `${requestTimeoutSeconds}s`,
  };
  let inARow = 0;
  let firstOfRow = startedAt;
  const failures = {};
  while (inARow < recoveryProbes && Date.now() < deadline) {
    const sentAt = Date.now();
    const response = http.post(`${authorizationApiUrl}/cards`, JSON.stringify({ currency }), params);
    if (response.status === 201) {
      firstOfRow = inARow === 0 ? sentAt : firstOfRow;
      inARow++;
    } else {
      inARow = 0;
      const outcome = `${response.status} ${errorCode(response) ?? response.error ?? ''}`.trim();
      failures[outcome] = (failures[outcome] ?? 0) + 1;
      recoveryFailures.add(1, { status: String(response.status), code: String(errorCode(response)) });
      sleep(1);
    }
  }
  const ok = inARow >= recoveryProbes;
  recovered.add(ok);
  if (ok) {
    recoveryDuration.add(firstOfRow - startedAt);
  }
  const failed = Object.entries(failures).map(([outcome, times]) => `${times} x ${outcome}`).join(', ') || 'none';
  console.log(
    (ok
      ? `Platform answering ${((firstOfRow - startedAt) / 1000).toFixed(1)}s after the teardown started.`
      : `Platform still failing ${recoveryTimeoutSeconds}s after the teardown started.`) + ` Failed probes: ${failed}.`,
  );
}

// The pool of lib/pool.js with the card ids joined in one string of fixed-width ids.
function packPool(pool) {
  const idWidth = pool.cards[0].id.length;
  if (pool.cards.some((card) => card.id.length !== idWidth)) {
    throw new Error('Pool setup failed: the card ids do not all have the same length, so they cannot be packed.');
  }
  return {
    amount: pool.sizing.amount,
    merchantAccountIds: pool.merchantAccountIds,
    cardCount: pool.cards.length,
    idWidth,
    cardIds: pool.cards.map((card) => card.id).join(''),
  };
}

// Same round-robin as pickFromPool, on the packed pool: card and merchant of exec.scenario.iterationInTest.
function pickFromPacked(pool) {
  const iteration = exec.scenario.iterationInTest;
  const start = (iteration % pool.cardCount) * pool.idWidth;
  return {
    cardId: pool.cardIds.slice(start, start + pool.idWidth),
    merchantAccountId: pool.merchantAccountIds[iteration % pool.merchantAccountIds.length],
  };
}

// Tag of the stage the scenario is in: warmup, then one per rate.
function currentStage() {
  const elapsed = (Date.now() - exec.scenario.startTime) / 1000 - warmupSeconds;
  if (elapsed < 0) {
    return 'warmup';
  }
  return stageTags[Math.min(rates.length - 1, Math.floor(elapsed / stageSeconds))];
}

const summary = summaryFor('stress', report);

// Adds the per-stage results to the JSON file (`stress`) and prints them after k6's summary.
export function handleSummary(data) {
  data.stress = stageResults(data);
  return summary(data);
}

// Per stage: target and achieved rate, dropped iterations, latency, errors and the thresholds it passed. A stage that
// started no iteration (an interrupted run) is not judged: k6 reports p95 0 and rate 0 for its empty sub-metrics, so its
// `passes` and `withinThresholds` are null, and it counts for neither `firstFailing` nor the knee.
// Dropped = target x duration - iterations started in the stage, since k6 tags dropped_iterations with the scenario
// only. It is an estimate: at each jump k6 may schedule an iteration less, so it is 0 when k6's own total is 0.
function stageResults(data) {
  const metric = (name) => data.metrics[name]?.values ?? {};
  const count = (name) => metric(name).count ?? 0;
  const droppedTotal = count('dropped_iterations{scenario:stress}');

  const stageRows = rates.map((rate, index) => {
    const tag = `stage:${stageTags[index]}`;
    const duration = metric(`http_req_duration{${tag}}`);
    const startedCount = count(`stress_iterations_started{${tag}}`);
    const failed = metric(`http_req_failed{${tag}}`).rate;
    const judged = startedCount > 0;
    const passes = judged
      ? {
          p95: duration['p(95)'] !== undefined && duration['p(95)'] < limits.p95,
          p99: duration['p(99)'] !== undefined && duration['p(99)'] < limits.p99,
          failed: failed !== undefined && failed < limits.failed,
        }
      : { p95: null, p99: null, failed: null };
    return {
      stage: stageTags[index],
      targetRate: rate,
      seconds: stageSeconds,
      started: startedCount,
      achievedRate: startedCount / stageSeconds,
      dropped: droppedTotal === 0 ? 0 : Math.max(0, Math.round(rate * stageSeconds) - startedCount),
      approvedPerSecond: count(`authorizations_approved{${tag}}`) / stageSeconds,
      latencyMs: { p50: duration.med, p95: duration['p(95)'], p99: duration['p(99)'], max: duration.max },
      failedRate: failed,
      checksRate: metric(`checks{${tag}}`).rate,
      approved: count(`authorizations_approved{${tag}}`),
      declined: count(`authorizations_declined{${tag}}`),
      cardBlocked: count(`authorizations_declined{${tag},reason:card_blocked}`),
      ledgerUnavailable: count(`ledger_unavailable{${tag}}`),
      concurrencyConflict: count(`concurrency_conflict{${tag}}`),
      timeouts: count(`request_timeouts{${tag}}`),
      serverErrors: count(`server_errors{${tag}}`),
      otherErrors: count(`other_errors{${tag}}`),
      peakActiveVUs: metric(`stress_active_vus{${tag}}`).max,
      passes,
      withinThresholds: judged ? passes.p95 && passes.p99 && passes.failed : null,
    };
  });

  // Among the stages that ran: the first that crossed each threshold, and the knee, the last stage before the first one
  // that crossed any (the last that ran, if none did).
  const ran = stageRows.filter((row) => row.started > 0);
  const firstFailing = (key) => ran.find((row) => row.passes[key] === false)?.stage ?? null;
  const firstOutside = ran.findIndex((row) => row.withinThresholds === false);
  const knee = firstOutside === -1 ? ran[ran.length - 1]?.stage ?? null : ran[firstOutside - 1]?.stage ?? null;

  return {
    rates,
    stageSeconds,
    warmupSeconds,
    requestTimeoutSeconds,
    preAllocatedVUs,
    maxVUs,
    cards: sizing.cards,
    merchants: sizing.merchants,
    limits,
    stages: stageRows,
    firstFailing: { p95: firstFailing('p95'), p99: firstFailing('p99'), failed: firstFailing('failed') },
    knee,
    droppedTotal,
    peakActiveVUs: stageRows.reduce((peak, row) => Math.max(peak, row.peakActiveVUs ?? 0), 0),
    allocatedVUs: metric('vus_max').max,
    poolSetupMs: metric('pool_setup_duration').max,
    recovered: metric('platform_recovered').rate === 1,
    recoveryMs: metric('recovery_duration').max,
    recoveryProbesFailed: count('recovery_probes_failed'),
  };
}

// Table of the stages, after k6's own summary.
function report(data) {
  const result = data.stress;
  const ms = (value) => (value === undefined ? 'n/a' : value.toFixed(0));
  const percent = (value) => (value === undefined ? 'n/a' : `${(value * 100).toFixed(2)}%`);
  const mark = (pass) => (pass === null ? 'n/a' : pass ? 'ok' : 'FAIL');
  const stageName = (stage) => (stage === null ? 'none' : `${Number(stage)}/s`);

  const header = [
    'stage', 'target/s', 'achieved/s', 'dropped', 'approved/s', 'p50 ms', 'p95 ms', 'p99 ms', 'max ms', 'failed',
    '503', '409', 'timeout', '5xx', 'other', 'blocked', 'peak VUs', 'p95<250', 'p99<500', 'failed<1%',
  ];
  const rows = result.stages.map((row) => [
    row.stage,
    String(row.targetRate),
    row.achievedRate.toFixed(2),
    String(row.dropped),
    row.approvedPerSecond.toFixed(2),
    ms(row.latencyMs.p50),
    ms(row.latencyMs.p95),
    ms(row.latencyMs.p99),
    ms(row.latencyMs.max),
    percent(row.failedRate),
    String(row.ledgerUnavailable),
    String(row.concurrencyConflict),
    String(row.timeouts),
    String(row.serverErrors),
    String(row.otherErrors),
    String(row.cardBlocked),
    String(row.peakActiveVUs ?? 'n/a'),
    mark(row.passes.p95),
    mark(row.passes.p99),
    mark(row.passes.failed),
  ]);
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
  const line = (cells) => `  ${cells.map((cell, column) => cell.padStart(widths[column])).join('  ')}`;

  const setup = result.poolSetupMs === undefined ? 'n/a' : `${(result.poolSetupMs / 1000).toFixed(1)}s`;
  const lines = [
    `Stress (stages of ${result.stageSeconds}s, warm-up ${result.warmupSeconds}s at ${result.rates[0]}/s, ` +
      `request timeout ${result.requestTimeoutSeconds}s, ${result.cards} cards, ${result.merchants} merchants)`,
    line(header),
    ...rows.map(line),
    `  first stage over p95 < ${limits.p95} ms: ${stageName(result.firstFailing.p95)}, ` +
      `p99 < ${limits.p99} ms: ${stageName(result.firstFailing.p99)}, ` +
      `http_req_failed < ${limits.failed * 100}%: ${stageName(result.firstFailing.failed)}`,
    `  highest stage within every threshold (the knee): ${stageName(result.knee)}`,
    `  dropped iterations: ${result.droppedTotal} in k6's count (warm-up included)`,
    `  VUs: peak active ${result.peakActiveVUs ?? 'n/a'}, allocated ${result.allocatedVUs ?? 'n/a'} ` +
      `(${result.preAllocatedVUs} preallocated, MAX_VUS ${result.maxVUs})`,
    `  recovery:    ${
      result.recovered
        ? `answering ${(result.recoveryMs / 1000).toFixed(1)}s after the teardown started`
        : `NOT answering ${recoveryTimeoutSeconds}s after the teardown started`
    } (${result.recoveryProbesFailed} failed probes of POST /cards)`,
    `  pool setup:  ${setup}`,
  ];
  return lines.join('\n');
}

// STAGES: comma-separated whole rates, ascending, e.g. 25,50,100,200,400.
function stageRates(text) {
  const values = String(text)
    .split(',')
    .map((part) => Number(part.trim()));
  const valid =
    values.length > 0 &&
    values.every((value, index) => Number.isInteger(value) && value > 0 && (index === 0 || value > values[index - 1]));
  if (!valid) {
    throw new Error(`STAGES must be ascending whole rates separated by commas, e.g. 25,50,100, got ${text}.`);
  }
  return values;
}
