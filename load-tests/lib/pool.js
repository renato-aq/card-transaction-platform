// Pool of funded cards and merchants, created through the public APIs in k6's setup (ADR 0014, Data).
// The pool is sized so the fraud rules (ADR 0012) never fire: every card gets at most 3 approved purchases a minute,
// below the velocity threshold of 5, and every purchase has the same amount, so amount_above_average never fires.
import http from 'k6/http';
import exec from 'k6/execution';
import { sleep } from 'k6';
import { Trend } from 'k6/metrics';
import { authorizationApiUrl, ledgerApiUrl } from './config.js';

export const currency = 'BRL';

// At most this many approved purchases per card per minute (velocity rule: 5 in (t - 1 min, t]).
export const purchasesPerCardPerMinute = 3;

// Each card's balance covers its expected purchases times this factor.
const balanceFactor = 2;

// Requests per http.batch when creating accounts and cards.
const batchSize = 20;

// Top-ups all debit the one settlement account and conflict on its xmin (ADR 0006): few at a time, and a 409
// concurrency_conflict is retried.
const topUpBatchSize = 4;
const topUpAttempts = 10;

const jsonParams = { headers: { 'Content-Type': 'application/json' }, tags: { phase: 'setup' } };

// Time spent by setupPool, reported in the summary apart from the scenario's own metrics.
const poolSetupDuration = new Trend('pool_setup_duration', true);

// Sizing of the pool for a scenario. The scenario passes its defaults; the environment overrides them:
// RATE (purchases/s), DURATION (e.g. 30s, 2m, 1h), WARMUP (warm-up at the same rate before DURATION, e.g. 15s, 0s
// for none), AMOUNT (of every purchase), POOL_CARDS and POOL_MERCHANTS.
// `purchases` (total purchases of the run) defaults to the iterations of warm-up + duration (see phaseIterations);
// `cards` defaults to rate x 60 / 3.
export function poolSizing(defaults = {}) {
  const rate = positiveNumber('RATE', defaults.rate ?? 10);
  const durationSeconds = parseDuration('DURATION', __ENV.DURATION ?? defaults.duration ?? '2m');
  if (!(durationSeconds > 0)) {
    throw new Error(`DURATION must be longer than zero, got ${__ENV.DURATION ?? defaults.duration}.`);
  }
  const warmupSeconds = parseDuration('WARMUP', __ENV.WARMUP ?? defaults.warmup ?? '0s');
  const amount = positiveNumber('AMOUNT', defaults.amount ?? 10);
  const purchases =
    defaults.purchases ?? phaseIterations(rate, warmupSeconds) + phaseIterations(rate, durationSeconds);
  const cards = positiveInteger(
    'POOL_CARDS',
    defaults.cards ?? Math.max(1, Math.ceil((rate * 60) / purchasesPerCardPerMinute)),
  );
  const merchants = positiveInteger('POOL_MERCHANTS', defaults.merchants ?? 10);
  const purchasesPerCard = Math.ceil(purchases / cards);
  const cardBalance = Math.round(purchasesPerCard * amount * balanceFactor * 100) / 100;
  return { rate, durationSeconds, warmupSeconds, amount, purchases, cards, merchants, purchasesPerCard, cardBalance };
}

// Iterations a constant-arrival-rate phase of `seconds` at `rate` may start: k6 starts one more than rate x duration
// (751 for 50/s x 15 s), so this errs high; 0 for a phase that does not run.
export function phaseIterations(rate, seconds) {
  return seconds > 0 ? Math.ceil(rate * seconds) + 1 : 0;
}

// Creates the pool described by `sizing` (from poolSizing) and returns it as setup data:
// { sizing, settlementAccountId, merchantAccountIds: [...], cards: [{ id, ledgerAccountId }] }.
export function setupPool(sizing) {
  const startedAt = Date.now();

  const [settlement] = createAccounts('settlement', 1);
  const merchantAccountIds = createAccounts('merchant', sizing.merchants).map((account) => account.id);
  const cards = createCards(sizing.cards);
  topUpCards(settlement.id, cards, sizing.cardBalance);

  const elapsed = Date.now() - startedAt;
  poolSetupDuration.add(elapsed);
  console.log(
    `Pool ready in ${(elapsed / 1000).toFixed(1)}s: ${cards.length} cards with ${sizing.cardBalance} ${currency} each, ` +
      `${merchantAccountIds.length} merchants, ${sizing.amount} ${currency} per purchase.`,
  );

  return { sizing, settlementAccountId: settlement.id, merchantAccountIds, cards };
}

// Card and merchant of the current iteration, in round-robin by the iteration number of the scenario plus `offset`, so
// the purchases of a card are evenly spaced. Also returns that number (`iteration`) and the merchant's position in the
// pool (`merchantIndex`). exec.scenario.iterationInTest restarts at 0 in every scenario: a scenario
// that follows another one (e.g. the measured phase after a warm-up) passes the iterations before it as `offset`, so
// the round-robin carries on instead of starting over at the first card.
export function pickFromPool(pool, offset = 0) {
  const iteration = exec.scenario.iterationInTest + Math.ceil(offset);
  const merchantIndex = iteration % pool.merchantAccountIds.length;
  return {
    card: pool.cards[iteration % pool.cards.length],
    merchantAccountId: pool.merchantAccountIds[merchantIndex],
    iteration,
    merchantIndex,
  };
}

function createAccounts(type, count) {
  const body = JSON.stringify({ type, currency });
  return inBatches(count, batchSize, () => ['POST', `${ledgerApiUrl}/accounts`, body, jsonParams]).map(
    (response) => expectStatus(response, 201, `POST /accounts (${type})`).json(),
  );
}

function createCards(count) {
  const body = JSON.stringify({ currency });
  return inBatches(count, batchSize, () => ['POST', `${authorizationApiUrl}/cards`, body, jsonParams]).map(
    (response) => {
      const card = expectStatus(response, 201, 'POST /cards').json();
      return { id: card.id, ledgerAccountId: card.ledgerAccountId };
    },
  );
}

// Credits every card's account with `balance`, debited from the settlement account.
function topUpCards(settlementAccountId, cards, balance) {
  const requestFor = (card) => [
    'POST',
    `${ledgerApiUrl}/transactions`,
    JSON.stringify({
      description: 'Load test top-up',
      currency,
      entries: [
        { accountId: settlementAccountId, direction: 'debit', amount: balance },
        { accountId: card.ledgerAccountId, direction: 'credit', amount: balance },
      ],
    }),
    jsonParams,
  ];

  for (let start = 0; start < cards.length; start += topUpBatchSize) {
    let pending = cards.slice(start, start + topUpBatchSize);
    for (let attempt = 1; pending.length > 0; attempt++) {
      const responses = http.batch(pending.map(requestFor));
      const conflicted = [];
      responses.forEach((response, index) => {
        if (response.status === 409 && errorCode(response) === 'concurrency_conflict' && attempt < topUpAttempts) {
          conflicted.push(pending[index]);
        } else {
          expectStatus(response, 201, `POST /transactions (top-up of card ${pending[index].id})`);
        }
      });
      pending = conflicted;
      if (pending.length > 0) {
        sleep(0.05 * attempt * Math.random() + 0.01);
      }
    }
  }
}

// Sends `count` requests built by `requestAt(index)` in http.batch calls of at most `size`.
function inBatches(count, size, requestAt) {
  const responses = [];
  for (let start = 0; start < count; start += size) {
    const requests = [];
    for (let index = start; index < Math.min(count, start + size); index++) {
      requests.push(requestAt(index));
    }
    responses.push(...http.batch(requests));
  }
  return responses;
}

function expectStatus(response, status, call) {
  if (response.status !== status) {
    throw new Error(
      `Pool setup failed: ${call} returned ${response.status} instead of ${status}` +
        (response.error ? ` (${response.error})` : '') +
        `: ${response.body}`,
    );
  }
  return response;
}

// `code` of a ProblemDetails response, null when the body has none.
export function errorCode(response) {
  try {
    return response.json('code');
  } catch (error) {
    return null;
  }
}

export function positiveNumber(name, fallback) {
  const value = __ENV[name] === undefined ? fallback : Number(__ENV[name]);
  if (!(value > 0)) {
    throw new Error(`${name} must be a positive number, got ${__ENV[name] ?? fallback}.`);
  }
  return value;
}

export function positiveInteger(name, fallback) {
  const value = positiveNumber(name, fallback);
  if (!Number.isInteger(value)) {
    throw new Error(`${name} must be a whole number, got ${value}.`);
  }
  return value;
}

// A share from 0 to 1 (e.g. VOID_RATIO), from the environment or `fallback`.
export function ratio(name, fallback) {
  const value = __ENV[name] === undefined ? fallback : Number(__ENV[name]);
  if (!(value >= 0 && value <= 1)) {
    throw new Error(`${name} must be a number from 0 to 1, got ${__ENV[name] ?? fallback}.`);
  }
  return value;
}

// Seconds of a k6-style duration: 90s, 2m, 1h or a combination such as 1m30s. A unit is required: k6 itself reads a
// bare number as milliseconds, so the scenarios pass `${seconds}s` to k6, never the variable as given.
export function parseDuration(name, text) {
  const units = { h: 3600, m: 60, s: 1 };
  const trimmed = String(text).trim();
  const parts = /^(\d+(\.\d+)?[hms])+$/.test(trimmed) ? trimmed.match(/\d+(\.\d+)?[hms]/g) : null;
  if (!parts) {
    throw new Error(`${name} must look like 30s, 2m or 1h, got ${text}.`);
  }
  return parts.reduce((total, part) => total + parseFloat(part) * units[part.slice(-1)], 0);
}
