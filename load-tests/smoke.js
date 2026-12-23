// Smoke: 1 VU and a few iterations that create a card and read it back, to prove the integration with the platform.
import http from 'k6/http';
import { check } from 'k6';
import { authorizationApiUrl } from './lib/config.js';
import { summaryFor } from './lib/summary.js';

export const options = {
  vus: 1,
  iterations: 5,
  thresholds: {
    checks: ['rate==1'],
  },
};

const jsonHeaders = { headers: { 'Content-Type': 'application/json' } };

export default function () {
  const created = http.post(`${authorizationApiUrl}/cards`, JSON.stringify({ currency: 'BRL' }), jsonHeaders);
  const card = created.status === 201 ? created.json() : null;
  check(created, {
    'create card: status 201': (r) => r.status === 201,
    'create card: is active': () => card !== null && card.status === 'active',
    'create card: has a ledger account': () => card !== null && Boolean(card.ledgerAccountId),
  });
  if (card === null) {
    return;
  }

  const read = http.get(`${authorizationApiUrl}/cards/${card.id}`);
  check(read, {
    'read card: status 200': (r) => r.status === 200,
    'read card: same card': (r) => r.json('id') === card.id && r.json('currency') === 'BRL',
  });
}

export const handleSummary = summaryFor('smoke');
