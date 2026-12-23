# Load tests

k6 scripts that load test the platform through its public HTTP APIs ([ADR 0014](../docs/adr/0014-load-test-the-platform-with-k6-run-from-the-aspire-apphost.md)).
Each scenario is a `grafana/k6` container resource in the AppHost (pinned tag `2.4.0`), so k6 does not have to be
installed.

| Script     | Resource   | What it does                                                   |
|------------|------------|----------------------------------------------------------------|
| `smoke.js` | `k6-smoke` | 1 VU, 5 iterations on a minimal pool (2 cards, 1 merchant): reads a card back and authorizes a purchase, with checks |

## Running a scenario

1. Start the platform: `aspire run` (or `dotnet run --project src/CardPlatform.AppHost`).
2. In the Aspire dashboard, find the scenario's resource (e.g. `k6-smoke`). It is not started with the platform
   (`WithExplicitStart`): press **Start**. It waits for `authorization-api` and `ledger-api` to be ready.
3. Follow the run in the resource's console logs; the resource exits with code `0` when every threshold passes.

From the terminal, the same with the Aspire CLI:

```bash
aspire resource k6-smoke start
aspire logs k6-smoke
```

## Results

Every run writes its k6 summary to `load-tests/results/<scenario>-<timestamp>.json` (`lib/summary.js`) and keeps the
text summary in the console logs. `results/` is ignored by git; the AppHost creates it on start, since k6 does not
create the folder of a summary file.

The text summary uses `textSummary` from `https://jslib.k6.io/k6-summary/0.1.0/index.js`, which k6 downloads when the
script starts, so a run needs internet access (k6 has no built-in module for it).

## How the scripts find the APIs

The resource has `WithReference` to `authorization-api` and `ledger-api`, so Aspire injects their URLs as service
discovery variables, already pointing at a host that the container resolves (`aspire.dev.internal`, not `localhost`):

```
services__authorization-api__http__0=http://aspire.dev.internal:5272
services__ledger-api__http__0=http://aspire.dev.internal:5211
```

`lib/config.js` reads these variables (`__ENV`) and fails with a clear message when one is missing, so no URL is
passed with `WithEnvironment` and no port is hard-coded. To run a script with k6 outside Aspire, pass them by hand,
e.g. `k6 run -e services__authorization-api__http__0=http://localhost:5272 -e services__ledger-api__http__0=http://localhost:5211 smoke.js`
(the summary path is `/load-tests/results/`, as mounted in the container).

## Pool of cards and merchants

`lib/pool.js` prepares the data in k6's `setup`, through the public APIs ([ADR 0014](../docs/adr/0014-load-test-the-platform-with-k6-run-from-the-aspire-apphost.md), Data):
one `settlement` account and the merchant accounts (`POST /accounts` on the Ledger), the cards (`POST /cards` on the
Authorization API), and one top-up per card (`POST /transactions`: debit on the settlement account, credit on the
card's account).

```js
import { currency, pickFromPool, poolSizing, setupPool } from './lib/pool.js';

const sizing = poolSizing({ rate: 10, duration: '2m' }); // the scenario's defaults; the env vars below override them

export function setup() {
  return setupPool(sizing); // { sizing, settlementAccountId, merchantAccountIds, cards: [{ id, ledgerAccountId }] }
}

export default function (pool) {
  const { card, merchantAccountId } = pickFromPool(pool); // round-robin by exec.scenario.iterationInTest
  // ... POST /authorizations with pool.sizing.amount
}
```

The pool is sized so the fraud rules (ADR 0012) never fire and distort the results:

- **Velocity** (5 approved purchases of a card in `(t − 1 min, t]`): there are `ceil(rate × 60 / 3)` cards, so with
  the round-robin each card gets at most 3 purchases a minute, evenly spaced 20 s apart. At 4 a minute the purchase of
  60 s before falls on the open edge of the window and latency puts it inside about half the time.
- **Amount above average**: every purchase has the same amount.
- **Balance**: each card gets `ceil(purchases / cards) × amount × 2`, where `purchases` is `rate × duration` unless the
  scenario gives it.

| Variable         | Default (unless the scenario sets its own) | Meaning                                    |
|------------------|--------------------------------------------|--------------------------------------------|
| `RATE`           | `10`                                       | Purchases per second                       |
| `DURATION`       | `2m`                                       | Duration of the load (`90`, `30s`, `2m`, `1h`, `1m30s`) |
| `AMOUNT`         | `10`                                       | Amount of every purchase, in BRL           |
| `POOL_CARDS`     | `ceil(RATE × 60 / 3)`                      | Forces the number of cards                 |
| `POOL_MERCHANTS` | `10`                                       | Forces the number of merchants             |

Set them on the resource in `AppHost.cs` with `.WithEnvironment("RATE", "20")`, or with `-e RATE=20` when running k6
by hand. Forcing `POOL_CARDS` below the computed size can make the velocity rule block cards.

The setup sends its calls in `http.batch` (20 at a time) and fails with the call, the status and the body when one
fails. The top-ups all debit the same settlement account and conflict on its `xmin` (ADR 0006), so they go 4 at a
time and a `409` `concurrency_conflict` is retried. The setup's requests carry the tag `phase:setup`, and its time is
the `pool_setup_duration` metric of the summary, apart from the scenario's `iteration_duration`. A big pool takes
longer than k6's default `setupTimeout` of 60 s: raise it in the scenario's `options`.

**The pool stays in the databases after the run.** Every run creates a new pool (new settlement account, merchants
and cards), so runs in a row do not interfere with each other; the leftover data only grows the tables. Drop the
Postgres volume to start clean.

## Adding a scenario

Write the script in this folder, export `handleSummary = summaryFor('<scenario>')` from `lib/summary.js`, and add one
line to `AppHost.cs`: `AddK6Scenario("k6-<scenario>", "<scenario>.js");`.
