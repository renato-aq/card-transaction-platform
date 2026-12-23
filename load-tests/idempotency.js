// Idempotent retries (ADR 0014, ADR 0008): purchases start at a constant arrival rate on the funded pool of lib/pool.js,
// and part of them are sent again with the same Idempotency-Key and body, as a POS does after a timeout: some after the
// first answer (sequential), some at the same time as the first request (concurrent, http.batch), which races for the
// key's claim. Every final answer of a key must be the same response (status, body and Location), and a retry must
// never place a second hold: the teardown checks the balance of a sample of cards against one purchase per key.
// A warm-up at the same rate runs first as its own scenario; the latency and error thresholds only look at the measured
// scenario (`idempotency`), the divergence and balance thresholds at every phase.
import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { Counter, Gauge, Rate } from 'k6/metrics';
import { authorizationApiUrl, ledgerApiUrl } from './lib/config.js';
import {
  currency,
  errorCode,
  parseDuration,
  phaseIterations,
  pickFromPool,
  poolSizing,
  positiveInteger,
  ratio,
  setupPool,
} from './lib/pool.js';
import { summaryFor } from './lib/summary.js';

// RATE (purchases/s), DURATION, WARMUP, AMOUNT, POOL_CARDS and POOL_MERCHANTS: see lib/pool.js. A retry is the same
// purchase (one authorization, one approved event), so the pool's sizing of 3 purchases per card per minute holds per
// key; a card gets more requests than that, but the velocity rule counts approved authorizations.
const sizing = poolSizing({ rate: 20, duration: '2m', warmup: '15s' });

if (!Number.isInteger(sizing.rate)) {
  throw new Error(`RATE must be a whole number of purchases per second, got ${sizing.rate}.`);
}

// Share of the purchases sent more than once, share of those sent 3 times instead of 2, and share of those whose
// retries go out together with the first request instead of after its answer.
const retryRatio = ratio('RETRY_RATIO', 0.3);
const thirdSendRatio = ratio('THIRD_SEND_RATIO', 0.5);
const concurrentRatio = ratio('CONCURRENT_RATIO', 0.5);

// Pause before a sequential retry, after the previous answer.
const retryPauseSeconds = parseDuration('RETRY_PAUSE', __ENV.RETRY_PAUSE ?? '0.1s');

// A 409 idempotency_request_in_progress is answered by sending the request again after IN_PROGRESS_PAUSE, at most
// IN_PROGRESS_ATTEMPTS times; a request still in progress after that has no final answer.
const inProgressPauseSeconds = parseDuration('IN_PROGRESS_PAUSE', __ENV.IN_PROGRESS_PAUSE ?? '0.1s');
const inProgressAttempts = positiveInteger('IN_PROGRESS_ATTEMPTS', 20);

// Cards whose balance the teardown checks: the first BALANCE_SAMPLE of the pool.
const balanceSample = Math.min(sizing.cards, positiveInteger('BALANCE_SAMPLE', Math.min(sizing.cards, 20)));
const sampledCards = Array.from({ length: balanceSample }, (_, index) => index);

// An iteration is up to 3 requests plus the pauses: 2 VUs per purchase per second leave room for slow answers.
const preAllocatedVUs = positiveInteger('VUS', Math.max(10, sizing.rate * 2));
const maxVUs = positiveInteger('MAX_VUS', preAllocatedVUs * 4);

// Iterations of the warm-up, so the measured scenario carries on the round-robin of the pool (see authorize.js).
const warmupIterations = phaseIterations(sizing.rate, sizing.warmupSeconds);

const modes = ['single', 'sequential', 'concurrent'];

// Outcomes of the measured phase, per key (purchase).
const keys = new Counter('idempotency_keys');
const approved = new Counter('authorizations_approved');
const declined = new Counter('authorizations_declined');
const concurrencyConflict = new Counter('concurrency_conflict');
const ledgerUnavailable = new Counter('ledger_unavailable');
// 409 idempotency_request_in_progress answers (ADR 0008: another request holds the key's claim), sent again later.
const inProgress = new Counter('idempotency_in_progress');
// Requests still in progress after IN_PROGRESS_ATTEMPTS.
const unresolved = new Counter('idempotency_unresolved');
// Keys whose first final answer was a failure that is not stored (409 concurrency_conflict, 503, ...) and that a later
// request of the same key processed again, with a 2xx (ADR 0008: the failure only ends the claim).
const reprocessed = new Counter('idempotency_reprocessed');
// Every POST /authorizations answer that is not a 201, except the expected 409 idempotency_request_in_progress.
const authorizeFailed = new Rate('authorize_failed');

// Keys whose final answers disagree, in every phase: two 2xx answers with a different status, body or Location, a 422
// idempotency_key_reused for the same body, or a failure after a 2xx in the order the requests were sent. Must be 0.
const divergent = new Counter('idempotency_divergent');

// Bookkeeping of every phase (warm-up included) for the sampled cards, tagged with the card's index: keys and requests
// sent, keys approved, and keys of unknown outcome (no 2xx and a 5xx, a timeout or no answer: the hold may have been
// placed, ADR 0009).
const cardKeys = new Counter('card_keys');
const cardRetriedKeys = new Counter('card_retried_keys');
const cardRequests = new Counter('card_requests');
const cardApproved = new Counter('card_approved');
const cardUnknown = new Counter('card_unknown');
// Balance of each sampled card, read in the teardown, and whether it was read.
const cardBalance = new Gauge('card_balance');
const cardBalanceReads = new Counter('card_balance_reads');
// Signed difference, in integer cents, between the debits expected on each sampled card (AMOUNT per approved key, not
// per request) and the debit read in the teardown (loaded balance minus balance). `count==0` fails the run on a
// mismatch, as merchant_balance_diff in lifecycle.js; a balance that could not be read adds 1 cent.
const cardBalanceDiff = new Counter('card_balance_diff');
const amountCents = Math.round(sizing.amount * 100);
const loadedCents = Math.round(sizing.cardBalance * 100);

const scenarios = {
  idempotency: {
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
  scenarios.warmup = { ...scenarios.idempotency, duration: `${sizing.warmupSeconds}s`, startTime: '0s' };
}

// The `count>=0`, `rate>=0` and `value>=0` thresholds never fail: they only make k6 report those sub-metrics.
const visible = (names, condition = 'count>=0') => Object.fromEntries(names.map((name) => [name, [condition]]));
const thresholds = {
  // Latency of the first request and of a retry, apart.
  'http_req_duration{scenario:idempotency,attempt:first}': ['p(95)<250', 'p(99)<500'],
  'http_req_duration{scenario:idempotency,attempt:retry}': ['p(95)<250', 'p(99)<500'],
  // Errors: authorize_failed leaves out the expected 409 idempotency_request_in_progress. http_req_failed counts it as
  // a failure, so its threshold is only on the modes where no request races for the claim.
  'authorize_failed{scenario:idempotency}': ['rate<0.01'],
  'http_req_failed{scenario:idempotency,mode:single}': ['rate<0.01'],
  'http_req_failed{scenario:idempotency,mode:sequential}': ['rate<0.01'],
  'checks{scenario:idempotency}': ['rate>0.99'],
  // Every phase: no divergent answer and no card charged for a retry.
  idempotency_divergent: ['count==0'],
  ...Object.fromEntries(sampledCards.map((index) => [`card_balance_diff{card:${index}}`, ['count==0']])),
  ...visible([
    'http_req_duration{scenario:idempotency,attempt:retry,mode:sequential}',
    'http_req_duration{scenario:idempotency,attempt:retry,mode:concurrent}',
    'http_req_duration{scenario:idempotency,attempt:first,mode:single}',
  ], 'max>=0'),
  ...visible(['http_req_failed{scenario:idempotency}', 'http_req_failed{scenario:idempotency,mode:concurrent}'], 'rate>=0'),
  ...visible([
    'http_reqs{scenario:idempotency}',
    'http_reqs{scenario:idempotency,attempt:first}',
    'http_reqs{scenario:idempotency,attempt:retry}',
    'iterations{scenario:idempotency}',
    'dropped_iterations{scenario:idempotency}',
    ...modes.map((mode) => `idempotency_keys{mode:${mode}}`),
    ...modes.map((mode) => `idempotency_in_progress{mode:${mode}}`),
    ...sampledCards.flatMap((index) =>
      ['card_keys', 'card_retried_keys', 'card_requests', 'card_approved', 'card_unknown', 'card_balance_reads'].map(
        (name) => `${name}{card:${index}}`,
      ),
    ),
  ]),
  ...Object.fromEntries(sampledCards.map((index) => [`card_balance{card:${index}}`, ['value>=0']])),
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
  const measured = exec.scenario.name === 'idempotency';
  const { card, merchantAccountId, iteration } = pickFromPool(pool, measured ? warmupIterations : 0);
  const { sends, mode } = planAt(iteration);
  const cardIndex = iteration % pool.cards.length;
  const sampled = cardIndex < balanceSample;

  const key = crypto.randomUUID();
  const body = JSON.stringify({ cardId: card.id, merchantAccountId, amount: pool.sizing.amount, currency });
  const request = (attempt) => ({
    method: 'POST',
    url: `${authorizationApiUrl}/authorizations`,
    body,
    params: {
      headers: { ...jsonHeaders, 'Idempotency-Key': key },
      tags: { name: 'POST /authorizations', attempt, mode },
    },
  });

  let requests = 0;
  // Records one answer; a 409 idempotency_request_in_progress is sent again (as a retry) until it gets a final one.
  const finalAnswer = (response) => {
    for (let attempt = 1; ; attempt++) {
      requests++;
      const pending = response.status === 409 && errorCode(response) === 'idempotency_request_in_progress';
      authorizeFailed.add(response.status !== 201 && !pending);
      if (!pending) {
        return response;
      }
      if (measured) {
        inProgress.add(1, { mode });
      }
      if (attempt >= inProgressAttempts) {
        if (measured) {
          unresolved.add(1, { mode });
        }
        return null;
      }
      sleep(inProgressPauseSeconds);
      const retry = request('retry');
      response = http.request(retry.method, retry.url, retry.body, retry.params);
    }
  };

  // Final answers in the order the requests were sent (null: still in progress).
  const answers = [];
  if (mode === 'concurrent') {
    const batch = http.batch(Array.from({ length: sends }, (_, index) => request(index === 0 ? 'first' : 'retry')));
    batch.forEach((response) => answers.push(finalAnswer(response)));
  } else {
    for (let index = 0; index < sends; index++) {
      if (index > 0) {
        sleep(retryPauseSeconds);
      }
      const sent = request(index === 0 ? 'first' : 'retry');
      answers.push(finalAnswer(http.request(sent.method, sent.url, sent.body, sent.params)));
    }
  }

  const verdict = judge(answers, mode);
  divergent.add(verdict.divergent ? 1 : 0, { mode });

  const outcome = verdict.reference !== null ? verdict.reference.json() : null;
  check(verdict, {
    'authorize: status 201': (v) => v.reference !== null && v.reference.status === 201,
    'authorize: approved': () => outcome !== null && outcome.status === 'approved',
  });
  if (sends > 1) {
    check(verdict, {
      'retry: final answer for every request': (v) => v.unresolved === 0,
      'retry: same status, body and Location as the first answer': (v) => v.sameResponse,
      'retry: same authorization id': (v) => v.sameId,
      'retry: no failure after a stored answer': (v) => !v.failureAfterStored,
    });
  }

  if (sampled) {
    const tags = { card: String(cardIndex) };
    cardKeys.add(1, tags);
    cardRequests.add(requests, tags);
    if (sends > 1) {
      cardRetriedKeys.add(1, tags);
    }
    if (outcome !== null && outcome.status === 'approved') {
      // One purchase per key, whatever the number of requests.
      cardApproved.add(1, tags);
      cardBalanceDiff.add(amountCents, tags);
    } else if (outcome === null && verdict.unknown) {
      cardUnknown.add(1, tags);
    }
  }

  if (!measured) {
    return;
  }
  keys.add(1, { mode });
  if (verdict.reprocessed) {
    reprocessed.add(1, { mode });
  }
  if (outcome !== null && outcome.status === 'approved') {
    approved.add(1);
  } else if (outcome !== null) {
    declined.add(1, { reason: String(outcome.declineReason) });
  }
  for (const response of answers) {
    const code = response !== null && response.status >= 400 ? errorCode(response) : null;
    if (response !== null && response.status === 409 && code === 'concurrency_conflict') {
      concurrencyConflict.add(1);
    } else if (response !== null && response.status === 503 && code === 'ledger_unavailable') {
      ledgerUnavailable.add(1);
    }
  }
}

// Compares the final answers of one key. The API writes the first answer and every replay from the same stored text
// (AuthorizationEndpoints.AuthorizePurchaseAsync), so 2xx answers must be equal byte for byte, not only once parsed.
// `reference` is the first 2xx answer (null if none).
function judge(answers, mode) {
  const finals = answers.filter((response) => response !== null);
  const stored = finals.filter((response) => response.status >= 200 && response.status < 300);
  const reference = stored.length > 0 ? stored[0] : null;
  const sameResponse = stored.every(
    (response) =>
      response.status === reference.status &&
      response.body === reference.body &&
      response.headers.Location === reference.headers.Location,
  );
  const ids = stored.map((response) => idOf(response));
  const sameId = ids.every((id) => id !== null && id === ids[0]);
  const keyReused = finals.some(
    (response) => response.status === 422 && errorCode(response) === 'idempotency_key_reused',
  );
  // In sequential mode the answers are in time order: once a response is stored, every later answer is that response.
  // Concurrent answers have no order, so a failure next to a 2xx is a request that processed the key before it.
  const firstStored = answers.findIndex((response) => response !== null && response.status >= 200 && response.status < 300);
  const failureAfterStored =
    mode === 'sequential' &&
    firstStored >= 0 &&
    answers.some(
      (response, index) => index > firstStored && response !== null && response.status !== 0 && !isSuccess(response),
    );
  const failed = finals.filter((response) => !isSuccess(response));
  return {
    reference,
    unresolved: answers.length - finals.length,
    sameResponse,
    sameId,
    failureAfterStored,
    divergent: !sameResponse || !sameId || keyReused || failureAfterStored,
    // A failure that is not stored, followed (or, concurrently, accompanied) by a 2xx of the same key.
    reprocessed: reference !== null && failed.length > 0 && !failureAfterStored,
    // No 2xx, and a request that may have placed the hold: no answer, a 5xx (503 ledger_unavailable included) or a
    // request still in progress.
    unknown:
      reference === null &&
      (answers.length > finals.length || finals.some((response) => response.status === 0 || response.status >= 500)),
  };
}

function isSuccess(response) {
  return response.status >= 200 && response.status < 300;
}

function idOf(response) {
  try {
    return response.json('id') ?? null;
  } catch (error) {
    return null;
  }
}

// How global iteration `iteration` sends its purchase. As in lifecycle.js, the fractional parts of iteration x golden
// ratio spread evenly over [0, 1), so about RETRY_RATIO of the purchases retry, deterministically per iteration; the
// lowest CONCURRENT_RATIO of that range are concurrent. A second sequence, on sqrt(2), independent of the first,
// picks the THIRD_SEND_RATIO of the retried purchases sent 3 times.
function planAt(iteration) {
  const golden = (Math.sqrt(5) - 1) / 2;
  const u = (iteration * golden) % 1;
  if (u >= retryRatio) {
    return { sends: 1, mode: 'single' };
  }
  const sends = (iteration * (Math.SQRT2 - 1)) % 1 < thirdSendRatio ? 3 : 2;
  return { sends, mode: u < retryRatio * concurrentRatio ? 'concurrent' : 'sequential' };
}

// Reads the balance of the sampled cards once every purchase is over; card_balance_diff's threshold fails the run when
// a card was debited more (or less) than one AMOUNT per approved key.
export function teardown(pool) {
  for (const index of sampledCards) {
    const response = http.get(`${ledgerApiUrl}/accounts/${pool.cards[index].ledgerAccountId}/balance`, {
      tags: { name: 'GET /accounts/{id}/balance', phase: 'teardown' },
    });
    const tags = { card: String(index) };
    if (response.status !== 200) {
      console.error(`Balance of card ${index} not read: ${response.status} ${response.body}`);
      cardBalanceDiff.add(1, tags);
      continue;
    }
    const balance = response.json('balance.amount');
    cardBalance.add(balance, tags);
    cardBalanceReads.add(1, tags);
    // Subtracts the debit read: loaded balance minus current balance (the holds and captures of the card, ADR 0007).
    cardBalanceDiff.add(Math.round(balance * 100) - loadedCents, tags);
  }
}

const baseSummary = summaryFor('idempotency', report);

export function handleSummary(data) {
  // Kept in the JSON file too, under `balance_check`.
  data.balance_check = balanceCheck(data);
  return baseSummary(data);
}

// For every sampled card: the debit (loaded balance minus balance) should be one AMOUNT per approved key. With keys of
// unknown outcome the card's check is inconclusive and only passes if the debit is within the range they allow.
function balanceCheck(data) {
  const count = (name) => data.metrics[name]?.values?.count ?? 0;
  const cards = sampledCards.map((index) => {
    const read = count(`card_balance_reads{card:${index}}`) > 0;
    const balance = data.metrics[`card_balance{card:${index}}`]?.values?.value;
    const approvedKeys = count(`card_approved{card:${index}}`);
    const unknown = count(`card_unknown{card:${index}}`);
    const expected = round2(approvedKeys * sizing.amount);
    const debit = read ? round2(sizing.cardBalance - balance) : null;
    let result;
    if (!read) {
      result = 'not read';
    } else if (unknown === 0) {
      result = debit === expected ? 'match' : 'MISMATCH';
    } else {
      const within = debit >= expected && debit <= round2((approvedKeys + unknown) * sizing.amount);
      result = within ? 'inconclusive (within range)' : 'MISMATCH';
    }
    return {
      card: index,
      balance: read ? round2(balance) : null,
      keys: count(`card_keys{card:${index}}`),
      retriedKeys: count(`card_retried_keys{card:${index}}`),
      requests: count(`card_requests{card:${index}}`),
      approved: approvedKeys,
      unknown,
      debit,
      expected,
      result,
    };
  });
  const passed = cards.every((card) => card.result === 'match');
  return { passed, loaded: sizing.cardBalance, cards };
}

// Short report of the measured phase, after k6's own summary.
function report(data) {
  const metric = (name) => data.metrics[name]?.values ?? {};
  const count = (name) => metric(name).count ?? 0;
  const ms = (value) => (value === undefined ? 'n/a' : `${value.toFixed(1)} ms`);
  const latency = (label, tags) => {
    const duration = metric(`http_req_duration{scenario:idempotency,${tags}}`);
    return (
      `  ${label.padEnd(18)} p50 ${ms(duration.med)}, p95 ${ms(duration['p(95)'])}, p99 ${ms(duration['p(99)'])}, ` +
      `max ${ms(duration.max)}`
    );
  };
  const failedLine = (label, name) => {
    const failed = metric(name);
    return `  ${label.padEnd(26)} ${((failed.rate ?? 0) * 100).toFixed(2)}% (${(failed.passes ?? 0) + (failed.fails ?? 0)} requests)`;
  };

  const iterations = count('iterations{scenario:idempotency}');
  const setupMs = metric('pool_setup_duration').max;
  const check = data.balance_check;
  const lines = [
    'Idempotent retries (measured phase, without setup and warm-up)',
    `  target:      ${sizing.rate} purchases/s for ${sizing.durationSeconds}s (warm-up ${sizing.warmupSeconds}s), ` +
      `${(retryRatio * 100).toFixed(0)}% retried (${(concurrentRatio * 100).toFixed(0)}% of them concurrent, ` +
      `${(thirdSendRatio * 100).toFixed(0)}% sent 3 times), ${sizing.cards} cards, ${sizing.merchants} merchants`,
    `  achieved:    ${(iterations / sizing.durationSeconds).toFixed(2)} purchases/s (${iterations} iterations, ` +
      `${count('dropped_iterations{scenario:idempotency}')} dropped), ${count('http_reqs{scenario:idempotency}')} requests`,
    `  keys:        ${modes.map((mode) => `${mode} ${count(`idempotency_keys{mode:${mode}}`)}`).join(', ')}`,
    'Latency',
    `${latency('first request', 'attempt:first')} (${count('http_reqs{scenario:idempotency,attempt:first}')} requests)`,
    `${latency('retry', 'attempt:retry')} (${count('http_reqs{scenario:idempotency,attempt:retry}')} requests)`,
    latency('  sequential retry', 'attempt:retry,mode:sequential'),
    latency('  concurrent retry', 'attempt:retry,mode:concurrent'),
    latency('first, no retry', 'attempt:first,mode:single'),
    'Errors',
    failedLine('authorize_failed', 'authorize_failed{scenario:idempotency}'),
    failedLine('http_req_failed (all)', 'http_req_failed{scenario:idempotency}'),
    ...modes.map((mode) => failedLine(`http_req_failed ${mode}`, `http_req_failed{scenario:idempotency,mode:${mode}}`)),
    'Idempotency',
    `  divergent keys (all phases):  ${count('idempotency_divergent')}`,
    `  409 in progress answers:      ${count('idempotency_in_progress')} ` +
      `(${modes.map((mode) => `${mode} ${count(`idempotency_in_progress{mode:${mode}}`)}`).join(', ')}), ` +
      `${count('idempotency_unresolved')} still in progress after ${inProgressAttempts} attempts`,
    `  reprocessed after a failure:  ${count('idempotency_reprocessed')}`,
    'Outcomes (per key)',
    `  authorized:  ${count('authorizations_approved')} approved, ${count('authorizations_declined')} declined`,
    `  409 concurrency_conflict: ${count('concurrency_conflict')} answers`,
    `  503 ledger_unavailable:   ${count('ledger_unavailable')} answers`,
    `  checks:      ${((metric('checks{scenario:idempotency}').rate ?? 0) * 100).toFixed(2)}% passed`,
    `Balance check of ${sampledCards.length} cards (all phases, loaded with ${sizing.cardBalance}): ` +
      `${check.passed ? 'PASSED' : 'NOT PASSED'}`,
    ...check.cards.map(
      (card) =>
        `  card ${card.card}: ${card.keys} keys (${card.retriedKeys} retried), ${card.requests} requests, ` +
        `${card.approved} approved x ${sizing.amount} = ${card.expected}, debit ${card.debit ?? 'n/a'}` +
        (card.unknown > 0 ? `, ${card.unknown} with unknown outcome` : '') +
        ` -> ${card.result}`,
    ),
    `  pool setup:  ${setupMs === undefined ? 'n/a' : `${(setupMs / 1000).toFixed(1)}s`}`,
  ];
  return lines.join('\n');
}

function round2(value) {
  return Math.round(value * 100) / 100;
}
