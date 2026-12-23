// Smoke: 1 VU and a few iterations on a minimal pool, each reading a card back and authorizing a purchase on it, to
// prove the integration with the platform.
import http from 'k6/http';
import { check } from 'k6';
import { authorizationApiUrl } from './lib/config.js';
import { currency, pickFromPool, poolSizing, setupPool } from './lib/pool.js';
import { summaryFor } from './lib/summary.js';

const iterations = 5;

// Minimal pool: 2 cards share the 5 purchases, at most 3 each, below the velocity threshold.
const sizing = poolSizing({ purchases: iterations, cards: 2, merchants: 1 });

export const options = {
  vus: 1,
  iterations,
  thresholds: {
    checks: ['rate==1'],
  },
};

const jsonHeaders = { 'Content-Type': 'application/json' };

export function setup() {
  return setupPool(sizing);
}

export default function (pool) {
  const { card, merchantAccountId } = pickFromPool(pool);

  const read = http.get(`${authorizationApiUrl}/cards/${card.id}`);
  check(read, {
    'read card: status 200': (r) => r.status === 200,
    'read card: is active': (r) => r.json('id') === card.id && r.json('status') === 'active',
  });

  const authorized = http.post(
    `${authorizationApiUrl}/authorizations`,
    JSON.stringify({ cardId: card.id, merchantAccountId, amount: pool.sizing.amount, currency }),
    { headers: { ...jsonHeaders, 'Idempotency-Key': crypto.randomUUID() } },
  );
  check(authorized, {
    'authorize purchase: status 201': (r) => r.status === 201,
    'authorize purchase: approved': (r) => r.status === 201 && r.json('status') === 'approved',
  });
}

export const handleSummary = summaryFor('smoke');
