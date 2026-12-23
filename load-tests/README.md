# Load tests

k6 scripts that load test the platform through its public HTTP APIs ([ADR 0014](../docs/adr/0014-load-test-the-platform-with-k6-run-from-the-aspire-apphost.md)).
Each scenario is a `grafana/k6` container resource in the AppHost (pinned tag `2.4.0`), so k6 does not have to be
installed.

| Script     | Resource   | What it does                                                   |
|------------|------------|----------------------------------------------------------------|
| `smoke.js` | `k6-smoke` | 1 VU, 5 iterations on a minimal pool (2 cards, 1 merchant): reads a card back and authorizes a purchase, with checks |
| `authorize.js` | `k6-authorize` | Constant-rate authorization: `POST /authorizations` at a fixed arrival rate (default 50/s for 2 min, after a 15 s warm-up), with thresholds on latency, errors and checks |

## Running a scenario

1. Start the platform: `aspire run` (or `dotnet run --project src/CardPlatform.AppHost`).
2. In the Aspire dashboard, find the scenario's resource (e.g. `k6-smoke`). It is not started with the platform
   (`WithExplicitStart`): press **Start**. It waits for `authorization-api` and `ledger-api` to be ready.
3. Follow the run in the resource's console logs; the resource exits with code `0` when every threshold passes, and
   with k6's code `99` when one is crossed (the dashboard shows it as `Exited` with exit code 99).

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
- **Balance**: each card gets `ceil(purchases / cards) × amount × 2`, where `purchases` is the iterations of the
  warm-up plus those of the duration unless the scenario gives it. k6's `constant-arrival-rate` starts one more
  iteration than `rate × duration` (751 for 50/s × 15 s), so each phase counts `ceil(rate × seconds) + 1`
  (`phaseIterations`; 0 for a phase that does not run).

`pickFromPool(pool, offset)` takes the card of iteration `exec.scenario.iterationInTest + offset`. The iteration
number restarts at 0 in every k6 scenario, so a scenario that runs after another one (the measured phase after the
warm-up) passes the iterations before it as `offset` and the round-robin carries on, instead of giving the first cards
a second burst of purchases. The offset is `phaseIterations(rate, warm-up)`, `ceil(rate × warm-up) + 1`: with
`rate × warm-up` the last warm-up iteration and the first measured one would take the same card at the boundary.
Erring high only skips a card; `pickFromPool` rounds the offset up so the index is always whole.

| Variable         | Default (unless the scenario sets its own) | Meaning                                    |
|------------------|--------------------------------------------|--------------------------------------------|
| `RATE`           | `10`                                       | Purchases per second                       |
| `DURATION`       | `2m`                                       | Duration of the load (`30s`, `2m`, `1h`, `1m30s`; the unit is required) |
| `WARMUP`         | `0s`                                       | Warm-up at the same rate before `DURATION`, counted in the pool (`0s` for none) |
| `AMOUNT`         | `10`                                       | Amount of every purchase, in BRL           |
| `POOL_CARDS`     | `ceil(RATE × 60 / 3)`                      | Forces the number of cards                 |
| `POOL_MERCHANTS` | `10`                                       | Forces the number of merchants             |

Forcing `POOL_CARDS` below the computed size makes the velocity rule block cards (their purchases come back declined
with `card_blocked`).

### Setting the variables

Every key of the AppHost's `LoadTests` configuration section is passed to every k6 resource as an environment variable
of the same name, so the scenarios can be tuned without editing `AppHost.cs`. The simplest way is the AppHost's
environment, with `__` as the section separator:

```bash
LoadTests__RATE=20 LoadTests__DURATION=1m LoadTests__WARMUP=10s aspire run
```

The AppHost reads its configuration when it starts, so restart it to change the values; `dotnet user-secrets` or an
`appsettings.json` with a `LoadTests` section work too. When running k6 by hand, pass them with `-e RATE=20`.
k6's own options can be set the same way with the `K6_` variables k6 reads, e.g. `LoadTests__K6_SETUP_TIMEOUT=5m`.

The setup sends its calls in `http.batch` (20 at a time) and fails with the call, the status and the body when one
fails. The top-ups all debit the same settlement account and conflict on its `xmin` (ADR 0006), so they go 4 at a
time and a `409` `concurrency_conflict` is retried. The setup's requests carry the tag `phase:setup`, and its time is
the `pool_setup_duration` metric of the summary, apart from the scenario's `iteration_duration`. A big pool takes
longer than k6's default `setupTimeout` of 60 s: raise it in the scenario's `options` (`authorize.js` scales it with
the number of cards).

**The pool stays in the databases after the run.** Every run creates a new pool (new settlement account, merchants
and cards), so runs in a row do not interfere with each other; the leftover data only grows the tables. Drop the
Postgres volume to start clean.

## Constant-rate authorization (`authorize.js`)

The hot path of the platform, `POST /authorizations`, at a constant arrival rate (`constant-arrival-rate`: k6 starts
`RATE` iterations a second whatever the latency, adding VUs when responses slow down). Each iteration authorizes a
purchase of `AMOUNT` on the next card of the pool, with a new `Idempotency-Key`, and checks `201`,
`status: approved` and `declineReason: null`.

It runs as two k6 scenarios after the setup:

- `warmup`: `WARMUP` (default `15s`) at the same rate, to warm up the services' JIT, connection pools and caches. Its
  requests are tagged `scenario:warmup` and are left out of the thresholds and of the custom counters.
- `authorize`: the measured phase, `DURATION` at `RATE`, starting when the warm-up ends. The round-robin of the pool
  carries on from the warm-up (`pickFromPool(pool, phaseIterations(rate, warm-up))`, `ceil(RATE × WARMUP) + 1`, or 0
  without a warm-up), and the pool is sized for both phases.

| Variable   | Default        | Meaning                                                          |
|------------|----------------|------------------------------------------------------------------|
| `RATE`     | `50`           | Purchases per second (a whole number), in both phases            |
| `DURATION` | `2m`           | Duration of the measured phase                                   |
| `WARMUP`   | `15s`          | Duration of the warm-up (`0s` for none)                          |
| `VUS`      | `max(10, RATE)`| VUs allocated before the start, per phase (`preAllocatedVUs`)    |
| `MAX_VUS`  | `VUS × 4`      | Most VUs k6 may start per phase to hold the rate (`maxVUs`)      |

`AMOUNT`, `POOL_CARDS` and `POOL_MERCHANTS` work as above. The setup's timeout is `max(60 s, 0.1 s × cards)`; at the
default rate the pool is 1000 cards and was ready in about 21 s.

**Thresholds** (all on the measured phase, `{scenario:authorize}`): `http_req_duration` p95 < 250 ms and p99 < 500 ms,
`http_req_failed` < 1% and `checks` > 99%. They are the initial target and are not tuned to fit a result. If one is
crossed, k6 exits with `99` and the resource shows as `Exited` with exit code 99.

**Counters** of the measured phase:

| Metric                    | Counts                                                                       |
|---------------------------|------------------------------------------------------------------------------|
| `authorizations_approved` | `201` with `status: approved`                                                |
| `authorizations_declined` | `201` with `status: declined`, tagged `reason` (`card_blocked`, `currency_mismatch`, `insufficient_funds`) |
| `ledger_unavailable`      | `503` with `code: ledger_unavailable` (ADR 0009)                             |
| `concurrency_conflict`    | `409` with `code: concurrency_conflict` (ADR 0006)                           |

**Reading the summary.** The lines marked `{ scenario:authorize }` under `http_req_duration`, `http_req_failed`,
`checks`, `http_reqs`, `iterations` and `dropped_iterations` are the measured phase; the plain lines above them also
include the setup and the warm-up. The `count>=0` thresholds on some of them never fail: they only make k6 print those
sub-metrics. The per-second rates that k6 prints next to the counters divide by the whole run (setup and warm-up
included), so the script adds its own report at the end:

```
Authorization (measured phase, without setup and warm-up)
  target:      50/s for 120s (warm-up 15s), 1000 cards, 10 merchants
  achieved:    50.01/s (6001 iterations, 0 dropped)
  latency:     p50 13.6 ms, p95 475.7 ms, p99 660.0 ms, max 1165.3 ms
  failed:      3.92% of requests, checks 96.08% passed
  approved:    5766
  declined:    0 (card_blocked 0, currency_mismatch 0, insufficient_funds 0)
  503 ledger_unavailable:   0
  409 concurrency_conflict: 235
  pool setup:  20.6s
```

`achieved` is the measured iterations over `DURATION`; `dropped` iterations are the ones k6 could not start because
it ran out of VUs (raise `MAX_VUS`), so the rate was not held. The same values are in the JSON file, under the
metric names with `{scenario:authorize}`.

## Adding a scenario

Write the script in this folder, export `handleSummary = summaryFor('<scenario>')` from `lib/summary.js` (a second
argument, `report(data)`, returns text printed after k6's summary), and add one line to `AppHost.cs`: `AddK6Scenario("k6-<scenario>", "<scenario>.js");`.
