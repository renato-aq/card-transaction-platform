# Load tests

k6 scripts that load test the platform through its public HTTP APIs ([ADR 0014](../docs/adr/0014-load-test-the-platform-with-k6-run-from-the-aspire-apphost.md)).
Each scenario is a `grafana/k6` container resource in the AppHost (pinned tag `2.4.0`), so k6 does not have to be
installed.

| Script     | Resource   | What it does                                                   |
|------------|------------|----------------------------------------------------------------|
| `smoke.js` | `k6-smoke` | 1 VU, 5 iterations on a minimal pool (2 cards, 1 merchant): reads a card back and authorizes a purchase, with checks |
| `authorize.js` | `k6-authorize` | Constant-rate authorization: `POST /authorizations` at a fixed arrival rate (default 50/s for 2 min, after a 15 s warm-up), with thresholds on latency, errors and checks |
| `lifecycle.js` | `k6-lifecycle` | Full cycle: authorize, pause, then capture (80%) or void (20%), at a constant rate of cycles (default 20/s for 2 min, after a 15 s warm-up), with thresholds per step and a check of merchant balances |
| `idempotency.js` | `k6-idempotency` | Idempotent retries: 30% of the purchases sent 2 or 3 times with the same `Idempotency-Key`, half of them after the first answer and half concurrently with it, at a constant rate (default 20 purchases/s for 2 min, after a 15 s warm-up), with zero divergent answers, latency of first request vs retry, and a check of card balances |
| `stress.js` | `k6-stress` | Stress: `POST /authorizations` in a staircase of arrival rates (default 25, 50, 100, 200 and 400/s, 1 min each, after a 10 s warm-up), with latency, errors and dropped iterations per stage, and the stage where each threshold starts to fail; it exits `0` when it runs to the end |

## Running a scenario

1. Start the platform: `aspire run` (or `dotnet run --project src/CardPlatform.AppHost`).
2. In the Aspire dashboard, find the scenario's resource (e.g. `k6-smoke`). It is not started with the platform
   (`WithExplicitStart`): press **Start**. It waits for `authorization-api` and `ledger-api` to be ready.
3. Follow the run in the resource's console logs; the resource exits with code `0` when every threshold passes, and
   with k6's code `99` when one is crossed (the dashboard shows it as `Exited` with exit code 99). `k6-stress` is the
   exception: it is meant to cross the thresholds, so it judges them per stage in its summary and exits `0` when it
   runs to the end (see below).

From the terminal, the same with the Aspire CLI:

```bash
aspire resource k6-smoke start
aspire logs k6-smoke
```

## Results

Every run writes its k6 summary to `load-tests/results/<scenario>-<timestamp>.json` (`lib/summary.js`) and keeps the
text summary in the console logs. `results/` is ignored by git; the AppHost creates it on start, since k6 does not
create the folder of a summary file.

The published numbers (Release build, 3 runs of each scenario on a clean database, median) are in
[docs/load-tests.md](../docs/load-tests.md), with how to reproduce them. The example reports and the measurements
quoted in the sections below were taken during development with the Debug build (what `aspire run` starts), so they
are not the published results.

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
  // also returned: `iteration` (the number it used) and `merchantIndex` (the merchant's position in the pool)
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

## Full cycle (`lifecycle.js`)

Real use of a purchase: every authorization is closed afterwards. Each iteration (a **cycle**) authorizes a purchase of
`AMOUNT` on the next card of the pool, waits `PAUSE`, and then captures it (`POST /authorizations/{id}/capture`) or
voids it (`POST /authorizations/{id}/void`). It exercises what `authorize.js` does not: holds closed in the Ledger
(ADR 0007), the hot `holds` and merchant accounts under optimistic concurrency (ADR 0006), and two outbox events per
purchase (ADR 0010). A declined or failed authorization ends the cycle without a second request.

Cycles start at a constant arrival rate, in a `warmup` scenario and then the measured `lifecycle` scenario, as in
`authorize.js` (same round-robin offset, same pool sizing: one purchase per cycle, so each card still gets at most 3
purchases a minute; a capture or void is the same purchase for the velocity rule).

| Variable         | Default            | Meaning                                                              |
|------------------|--------------------|----------------------------------------------------------------------|
| `RATE`           | `20`               | Cycles per second (a whole number), in both phases; each cycle is two requests |
| `DURATION`       | `2m`               | Duration of the measured phase                                       |
| `WARMUP`         | `15s`              | Duration of the warm-up (`0s` for none)                              |
| `PAUSE`          | `0.5s`             | Pause between the authorization and its capture or void (`0s`, `0.2s`, `1s`) |
| `VOID_RATIO`     | `0.2`              | Share of the cycles that end in a void (0 to 1); the rest are captured |
| `BALANCE_SAMPLE` | `min(5, merchants)`| Merchants whose balance the teardown checks (the first ones of the pool) |
| `VUS`            | `max(10, RATE × (PAUSE + 1 s))` | VUs allocated before the start, per phase             |
| `MAX_VUS`        | `VUS × 4`          | Most VUs k6 may start per phase                                      |

`AMOUNT`, `POOL_CARDS` and `POOL_MERCHANTS` work as above. The default rate is lower than `authorize.js`'s because a
cycle is two Ledger writes on the hot accounts: 20 cycles/s is 20 authorizations, 16 captures and 4 voids a second.

**Capture or void.** The choice is deterministic per iteration (across both phases): iteration `i` voids when the
fractional part of `i × 0.618…` (the golden ratio) is below `VOID_RATIO`. That sequence spreads evenly over `[0, 1)`,
also within the iterations of each merchant (every `POOL_MERCHANTS`-th one), so every merchant gets about the same
share of voids; `i mod 5 == 0` would make merchants 0 and 5 void every time with 10 merchants. Caveat: the golden
ratio's own pattern aliases when `POOL_MERCHANTS` is a Fibonacci number ≥ 55 (55, 89, 144, …): `POOL_MERCHANTS × 0.618…`
is then almost a whole number, so a merchant's sequence drifts slowly (by `0.008` a cycle with 55, `0.005` with 89,
`0.003` with 144) and, over a run's few dozen cycles per merchant, some merchants always void and others never do. The
global ratio and the balance check stay correct; only the per-merchant share is skewed.

A capture or void answered with `409` is not retried: the purchase stays `Approved` with its hold pending (the money
stays reserved on the card) and the cycle produces one event, not two.

**Thresholds** (measured phase, per step, on the tag `step` = `authorize`, `capture` or `void`):
`http_req_duration{scenario:lifecycle,step:<step>}` p95 < 250 ms and p99 < 500 ms, and
`http_req_failed{scenario:lifecycle,step:<step>}` < 1%. Checks: `201` and `status: approved` on the authorization,
`200` and `status: captured` / `voided` on the capture or void.

**Counters** of the measured phase: `authorizations_approved`, `authorizations_declined` (tagged `reason`),
`cycles_captured` and `cycles_voided` (the real ratio), `hold_not_pending`, `concurrency_conflict` and
`ledger_unavailable`, the last three tagged with the `step` where they happened.

### Balance check

Every run creates its merchants, so a merchant's balance in the Ledger is the sum of the amounts captured for it in
this run. k6 VUs share no state and the teardown cannot read metrics, so the check is split:

- every iteration knows its merchant's index in the pool (the round-robin of `pickFromPool`), and counts a
  `200 captured` in `merchant_captures{merchant:<index>}`; a capture with **no answer, a `5xx` or a timeout** counts in
  `merchant_captures_unknown{merchant:<index>}` instead, since the Ledger may have captured the hold after the
  Authorization gave up (ADR 0009). Both count every phase, warm-up included, as the balance does. A `409` or a `422`
  did not move money (the Ledger's transaction was rolled back, or the hold was already closed), so it counts in
  neither;
- the `teardown`, after every cycle is over, reads the balance of the first `BALANCE_SAMPLE` merchants
  (`GET /accounts/{id}/balance` on the Ledger) into the gauge `merchant_balance{merchant:<index>}`;
- `handleSummary` compares, for each sampled merchant, the balance with `merchant_captures × AMOUNT`, prints the
  result and writes it to the JSON file under `balance_check` (`passed`, and per merchant `balance`, `captures`,
  `unknown`, `expected`, `result`).

A merchant **matches** when the balance equals the expected sum. With captures of unknown outcome the check is
**inconclusive**: it says whether the balance is within `[captures, captures + unknown] × AMOUNT`, and the run's check
is not passed. A balance outside the range is a **MISMATCH**. "The scenario ended successfully" therefore means no
capture of a sampled merchant had an unknown outcome; then the comparison is exact.

k6 decides the exit code before `handleSummary` runs, so the comparison above is the detail, and the exit code comes
from a threshold on the signed counter `merchant_balance_diff{merchant:<index>}` (sampled merchants only, in integer
cents so amounts like `0.10` compare exactly): every `200 captured` adds `AMOUNT` in cents, and the teardown subtracts
the balance it read in cents. The threshold `count==0` for each sampled merchant fails the run (exit code `99`) when
the balance differs from the confirmed captures.

- **Unknown outcomes** add nothing to the difference (the teardown cannot know them). If the Ledger did capture them,
  the balance is higher than the confirmed captures, the difference is negative and the threshold fails, while the
  report marks the merchant `inconclusive`. If none of them moved money, the threshold passes and the report still
  says `inconclusive` (`balance_check.passed` is `false`). So a run with unknown outcomes may exit `99` without a real
  inconsistency: look at the `Balance check` line before calling it a bug.
- **A balance that could not be read** (any answer but `200`) adds 1 cent to the difference instead of the balance,
  so the difference cannot be zero and the threshold fails; the report says `not read` and the error is logged.

### Events on the `authorizations` topic

Each completed cycle writes two events through the outbox: `authorization.approved` and `authorization.captured` or
`authorization.voided` (a declined purchase writes one, `authorization.declined`). The counter
`authorization_events_expected` (all phases) counts the events the run should have produced: one per `201`
authorization and one per `200` capture or void. The outbox is published
asynchronously, so compare after it has drained, not as a threshold:

```bash
# end offsets of the topic, before and after the run: the difference is the run's events
docker exec <kafka container> kafka-get-offsets --bootstrap-server localhost:29092 --topic authorizations
# or the Fraud Worker's history: in psql on frauddb (docker exec -it <postgres container> psql -U postgres -d frauddb,
# with the password of the postgres resource)
#   select type, count(*) from processed_messages where processed_at > '<start of the run, UTC>' group by type;
```

### Reading the summary

The per-step lines are under `http_req_duration` and `http_req_failed`, marked `{ scenario:lifecycle,step:<step> }`.
The report at the end has the same numbers, the real ratio of captures and voids, the error counters and the balance
check. From a run at the default rate (Debug build, 20 cycles/s):

```
Full cycle (measured phase, without setup and warm-up)
  target:      20 cycles/s for 120s (warm-up 15s), pause 0.5s, 20% voids, 400 cards, 10 merchants
  achieved:    20.01 cycles/s (2401 iterations, 0 dropped)
Latency and failures per step
  authorize p50 13.3 ms, p95 390.1 ms, p99 564.0 ms, max 1033.6 ms; 0.79% failed (2401 requests)
  capture   p50 10.6 ms, p95 392.7 ms, p99 587.1 ms, max 1022.8 ms; 1.52% failed (1904 requests)
  void      p50 10.3 ms, p95 392.2 ms, p99 542.1 ms, max 712.8 ms; 0.84% failed (478 requests)
Outcomes
  authorized:  2382 approved, 0 declined
  closed:      1875 captured (79.8%), 474 voided (20.2%)
  hold_not_pending:         0
  409 concurrency_conflict: 52 (authorize 19, capture 29, void 4)
  503 ledger_unavailable:   0 (authorize 0, capture 0, void 0)
  checks:      98.91% passed
Balance check of 5 merchants (all phases): PASSED
  merchant 0: balance 2070, 207 captures x 10 = 2070 -> match
  ...
Events expected on the authorizations topic (all phases): 5333
  pool setup:  8.6s
```

## Idempotent retries (`idempotency.js`)

A POS that gets no answer sends the same purchase again with the same `Idempotency-Key` (ADR 0008). This scenario does
that under load and shows that a retry returns the same response and never places a second hold, and how much a retry
costs next to a new purchase. Purchases start at a constant arrival rate on the pool, in a `warmup` scenario and then
the measured `idempotency` scenario, as in `authorize.js` (same round-robin offset and pool sizing). Each iteration is
**one purchase (one key)**, sent in one of three modes:

- `single`: one request, as in `authorize.js`;
- `sequential`: 2 or 3 requests, each one `RETRY_PAUSE` after the answer of the previous one (a retry after a timeout);
- `concurrent`: 2 or 3 requests in one `http.batch`, so the retries race the first request for the key's claim.

The mode is deterministic per global iteration (across both phases), as the void of `lifecycle.js`: iteration `i`
retries when the fractional part of `i × 0.618…` is below `RETRY_RATIO`, and is concurrent when it is below
`RETRY_RATIO × CONCURRENT_RATIO`; a second sequence, `i × 0.414…` (√2 − 1), sends `THIRD_SEND_RATIO` of the retried
purchases 3 times instead of 2. Caveat: per card the sequences drift slowly when `POOL_CARDS × 0.618…` is almost a whole
number (1000 cards, the pool at 50/s: `0.034` a purchase), so with that pool some cards retry every purchase and others
never; the global ratios and the balance check stay correct.

| Variable               | Default            | Meaning                                                              |
|------------------------|--------------------|----------------------------------------------------------------------|
| `RATE`                 | `20`               | Purchases (keys) per second, a whole number; retries come on top     |
| `DURATION`             | `2m`               | Duration of the measured phase                                       |
| `WARMUP`               | `15s`              | Duration of the warm-up (`0s` for none)                              |
| `RETRY_RATIO`          | `0.3`              | Share of the purchases sent more than once (0 to 1)                  |
| `CONCURRENT_RATIO`     | `0.5`              | Share of the retried purchases sent concurrently; the rest are sequential |
| `THIRD_SEND_RATIO`     | `0.5`              | Share of the retried purchases sent 3 times; the rest are sent twice |
| `RETRY_PAUSE`          | `0.1s`             | Pause before a sequential retry                                      |
| `IN_PROGRESS_PAUSE`    | `0.1s`             | Pause before sending again a request answered `409 idempotency_request_in_progress` |
| `IN_PROGRESS_ATTEMPTS` | `20`               | Most answers in progress a request accepts before giving up          |
| `BALANCE_SAMPLE`       | `min(20, cards)`   | Cards whose balance the teardown checks (the first ones of the pool) |
| `VUS`                  | `max(10, RATE × 2)`| VUs allocated before the start, per phase                            |
| `MAX_VUS`              | `VUS × 4`          | Most VUs k6 may start per phase                                      |

`AMOUNT`, `POOL_CARDS` and `POOL_MERCHANTS` work as above. At the defaults the run is about 1.7 requests per purchase
(about 34 requests/s). The default rate is `lifecycle.js`'s: a retry does not call the Ledger, but the first requests
still do, and at 50/s the Debug build crosses the latency thresholds (see below).

**Velocity.** A retry is the same authorization: the Authorization processes a key once and replays the stored response
afterwards, so it writes one `authorization.approved` event per key, and the Fraud Worker records purchases by
authorization id (`RecordApprovedPurchaseHandler`, a known id is `AlreadyRecorded`). The velocity rule therefore counts
keys, and the pool's 3 purchases per card per minute hold, although a card gets more requests than that.

### What the API does with a repeated key

Checked in the code before writing the checks (ADR 0008 describes the same):

- **The first answer and every replay are the same text.** `AuthorizationEndpoints.AuthorizePurchaseAsync` always
  writes the `StoredResponse`'s body with `TypedResults.Text(body, "application/json")` and its status code, and
  rebuilds `Location` from the reserved authorization id. The body is serialized once
  (`AuthorizationResponseFactory.Create`), saved as `text` with the key, and a replay returns that column
  (`IdempotencyKeyStore.FindAsync`). So 2xx answers of one key are compared **byte for byte**: status, body and
  `Location`; the `id` in the body is also compared once parsed, as its own check.
- **A concurrent request with the key answers `409` `idempotency_request_in_progress`.** The claim is one
  `INSERT … ON CONFLICT DO UPDATE … WHERE` statement (`IdempotencyKeyStore.TryClaimAsync`). A request that gets no row
  back is resolved by `IdempotentAuthorizePurchaseHandler.ResolveUnclaimedAsync`: a different request hash is `422`
  `idempotency_key_reused`, a stored response is returned as it is, and anything else (another request holds a live
  claim, or released it in the meantime) is `409` `idempotency_request_in_progress` (`Error.Conflict`). The client tries
  again later, so the script sends such a request again after `IN_PROGRESS_PAUSE`, until it gets a final answer (at
  most `IN_PROGRESS_ATTEMPTS`), and only final answers are compared. In the default run a concurrent retry got
  `409 in progress` about once on average (539 for 540 concurrent retries) and then the stored response.
- **Failures are not stored.** A failure of the purchase ends the claim (`EndClaimAsync`): `400`/`404` delete the key,
  anything else (`503` `ledger_unavailable`, `409` `concurrency_conflict` from the Ledger, an exception) only releases
  the claim, keeping the hash and the reserved authorization id. The next request with the key processes the purchase
  again with the same id and hold id, so a `409 concurrency_conflict` followed by a `201` for the same key is
  legitimate. It is counted as **reprocessed**, not as divergent.

The behaviour matches ADR 0008; no divergence was found.

### Checks and metrics

Per key, after every request of it has a final answer:

- `authorize: status 201` and `authorize: approved` on the key's first 2xx answer (a key rescued by a retry passes);
- for retried keys: `retry: final answer for every request`, `retry: same status, body and Location as the first
  answer`, `retry: same authorization id` and `retry: no failure after a stored answer` (sequential mode only: once a
  response is stored, a later request must get it, not an error; concurrent answers have no order).

A key is **divergent** (`idempotency_divergent`, every phase) when two of its 2xx answers differ in status, body,
`Location` or `id`, when a request gets `422 idempotency_key_reused` (the body is always the same), or when a
sequential request fails after a 2xx. Its threshold is `count==0`.

Every request is tagged `attempt` (`first` for the first request of a key, `retry` for the others, including the ones
sent again after `409 in progress`) and `mode` (`single`, `sequential` or `concurrent`); in a concurrent batch `first`
is the first request of the batch, though any of them may win the claim.

| Metric                    | Counts (measured phase unless said)                                       |
|---------------------------|---------------------------------------------------------------------------|
| `idempotency_keys`        | Keys, tagged `mode`                                                       |
| `idempotency_in_progress` | `409 idempotency_request_in_progress` answers, tagged `mode`              |
| `idempotency_unresolved`  | Requests still in progress after `IN_PROGRESS_ATTEMPTS`                   |
| `idempotency_reprocessed` | Keys with a failure that is not stored and a 2xx from a later (or concurrent) request |
| `idempotency_divergent`   | Divergent keys (every phase); must be 0                                   |
| `authorize_failed`        | Rate of answers that are not `201`, leaving out `409 in progress`         |
| `authorizations_approved`, `authorizations_declined` | Keys by outcome                                 |
| `concurrency_conflict`, `ledger_unavailable` | `409 concurrency_conflict` and `503 ledger_unavailable` answers |

**Thresholds.** Latency on the measured phase, apart for first requests and retries:
`http_req_duration{scenario:idempotency,attempt:first}` and `{…,attempt:retry}` p95 < 250 ms and p99 < 500 ms.
Errors: `http_req_failed` counts every `409`, including the expected `409 in progress` of the concurrent mode, so the
error threshold is `authorize_failed{scenario:idempotency}` < 1%, which counts every other non-`201` answer
(`409 concurrency_conflict` and `503` included). `http_req_failed` < 1% stays as a threshold on the modes where no
request races the claim (`mode:single` and `mode:sequential`); for the concurrent mode it is only reported. `checks`
> 99%, `idempotency_divergent` == 0 and the balance check below. They are not tuned to fit a result.

### Balance check of the cards

Every run creates its cards and loads each one with the pool's `cardBalance`, and a hold debits the card's account
(ADR 0007), so a card's debit is `loaded − balance`. It must be **one `AMOUNT` per key approved**, never per request.
As in `lifecycle.js`:

- every iteration knows its card's index (`iteration % cards`). For the first `BALANCE_SAMPLE` cards it counts the keys
  (`card_keys`), the retried keys (`card_retried_keys`) and the requests (`card_requests`), and, when the key's
  outcome is `201 approved`, `card_approved` and `AMOUNT` in cents on `card_balance_diff{card:<index>}`. A key without
  any 2xx whose requests got no answer, a `5xx` or stayed in progress has an **unknown outcome**
  (`card_unknown`): the hold may have been placed (ADR 0009);
- the `teardown` reads each sampled card's balance (`GET /accounts/{ledgerAccountId}/balance`) into
  `card_balance{card:<index>}` and adds `balance − loaded` in cents to `card_balance_diff`, whose `count==0` threshold
  fails the run when a card lost more (or less) than its approved keys. A balance that cannot be read adds 1 cent;
- `handleSummary` writes the comparison to the JSON file under `balance_check` and prints it: `match`, `MISMATCH`,
  `inconclusive (within range)` with keys of unknown outcome, or `not read`.

### Reading the summary

From a run at the default rate (Debug build, 20 purchases/s), which exited with `0`:

```
Idempotent retries (measured phase, without setup and warm-up)
  target:      20 purchases/s for 120s (warm-up 15s), 30% retried (50% of them concurrent, 50% sent 3 times), 400 cards, 10 merchants
  achieved:    20.01 purchases/s (2401 iterations, 0 dropped), 4019 requests
  keys:        single 1680, sequential 361, concurrent 360
Latency
  first request      p50 15.4 ms, p95 146.8 ms, p99 272.0 ms, max 487.5 ms (2401 requests)
  retry              p50 5.6 ms, p95 96.5 ms, p99 201.1 ms, max 356.9 ms (1618 requests)
    sequential retry p50 4.4 ms, p95 82.7 ms, p99 187.0 ms, max 356.9 ms
    concurrent retry p50 6.6 ms, p95 100.9 ms, p99 203.6 ms, max 315.1 ms
  first, no retry    p50 15.9 ms, p95 149.6 ms, p99 270.6 ms, max 487.5 ms
Errors
  authorize_failed           0.00% (4019 requests)
  http_req_failed (all)      13.41% (4019 requests)
  http_req_failed single     0.00% (1680 requests)
  http_req_failed sequential 0.00% (901 requests)
  http_req_failed concurrent 37.48% (1438 requests)
Idempotency
  divergent keys (all phases):  0
  409 in progress answers:      539 (single 0, sequential 0, concurrent 539), 0 still in progress after 20 attempts
  reprocessed after a failure:  0
Outcomes (per key)
  authorized:  2401 approved, 0 declined
  409 concurrency_conflict: 0 answers
  503 ledger_unavailable:   0 answers
  checks:      100.00% passed
Balance check of 20 cards (all phases, loaded with 140): PASSED
  card 0: 7 keys (4 retried), 18 requests, 7 approved x 10 = 70, debit 70 -> match
  ...
  pool setup:  7.5s
```

A replay is answered from `idempotency_keys` without calling the Ledger, so a retry costs about a third of a first
request at the median (5.6 ms against 15.4 ms). The `http_req_failed` of the concurrent mode is the `409 in progress`
answers (539 of its 1438 requests). At `RATE=50` (Debug) the run exits `99`: first requests p95 413 ms and p99 601 ms,
retries p95 251 ms, `authorize_failed` 1.59% (160 `409 concurrency_conflict`), but still 0 divergent keys, 51 keys
reprocessed after a `409 concurrency_conflict`, and the balance check passed.

## Stress (`stress.js`)

Finds up to which rate `POST /authorizations` stays within the thresholds on this machine and how it fails past it:
latency, `503 ledger_unavailable` (ADR 0009) or `409 concurrency_conflict` (ADR 0006). One k6 scenario, `stress`, with
the `ramping-arrival-rate` executor in a staircase: a warm-up at the first rate, then each rate of `STAGES` held for
`STAGE_DURATION`, with jumps of `0s` between stages. Each iteration is the purchase of `authorize.js` (new
`Idempotency-Key`, `AMOUNT` on the next card of the pool, checks `201` and `approved`).

| Variable           | Default              | Meaning                                                              |
|--------------------|----------------------|----------------------------------------------------------------------|
| `STAGES`           | `25,50,100,200,400`  | Rates of the stages, purchases/s: ascending whole numbers            |
| `STAGE_DURATION`   | `60s`                | How long each stage is held                                          |
| `WARMUP`           | `10s`                | Warm-up at the first rate before the first stage (`0s` for none), tagged `stage:warmup` |
| `REQUEST_TIMEOUT`  | `10s`                | k6's timeout of a request; a request without an answer by then counts as a timeout |
| `VUS`              | `top rate × 5`       | VUs allocated before the start (`preAllocatedVUs`)                   |
| `MAX_VUS`          | `top rate × REQUEST_TIMEOUT` | Most VUs k6 may start (`maxVUs`)                             |
| `RECOVERY_PROBES`  | `3`                  | `POST /cards` in a row that must answer `201` after the last stage   |
| `RECOVERY_TIMEOUT` | `2m`                 | How long the teardown waits for them                                 |

`AMOUNT`, `POOL_CARDS` and `POOL_MERCHANTS` work as above; `RATE` and `DURATION` do not apply. A full default run is
10 s + 5 × 60 s of load, plus the setup (about 3 min) and the recovery.

**Pool.** Sized for the top stage: `ceil(top rate × 60 / 3)` cards (8000 at 400/s), so with the round-robin a card gets
at most 3 purchases a minute at any stage, and the balance covers the iterations of the warm-up and of every stage
(`phaseIterations` of each). The setup's timeout is `max(60 s, 0.1 s × cards)` (13m20s at 8000 cards); 8000 cards were
ready in about 3 min (Debug). k6 gives every VU its own copy of the setup data, and the pool of 8000 cards took about
4.5 MB a VU (3.7 GB for 800 VUs), so the script keeps only the card ids, packed in one string (about 0.2 MB a VU), and
picks them with the same round-robin as `pickFromPool`.

**VUs.** `MAX_VUS` covers the top rate with every request waiting the whole `REQUEST_TIMEOUT` (Little's law: 400/s ×
10 s), so the VUs never cap the rate. `VUS` preallocates the top rate × 5 s, because an arrival-rate executor drops the
iterations that arrive while it initializes VUs it did not preallocate: with 800 preallocated VUs the 400/s stage
dropped 3027 iterations although k6 had only 2069 VUs of 4000; with 2000 it dropped none in one run and 434 (1.8%) in
another, where the stage needed 2187 VUs. The k6 container took about 2.4 GB with 2000 to 2200 VUs, about 1.1 MB a busy
VU: raise `VUS` up to `MAX_VUS` when the machine has the memory.

**Per stage.** Every iteration takes the stage from the time since the scenario started (an arrival-rate executor
starts an iteration on schedule or drops it, so the start time is the stage) and sets it as a VU tag
(`exec.vu.metrics.tags.stage`), so every metric of the iteration carries it: `stage:025` … `stage:400`, zero-padded to
sort. An iteration is counted in the stage it started in, even if its answer comes after the jump. The summary has, for
each stage, `http_req_duration`, `http_req_failed`, `checks` and these counters:

| Metric                      | Counts                                                                     |
|-----------------------------|----------------------------------------------------------------------------|
| `stress_iterations_started` | Iterations started; ÷ `STAGE_DURATION` is the achieved rate                |
| `stress_active_vus`         | Gauge of k6's active VUs, sampled at every start; its max is the stage's peak |
| `authorizations_approved`   | `201` with `status: approved`                                              |
| `authorizations_declined`   | `201` with `status: declined`, tagged `reason` (`card_blocked` is in the table) |
| `ledger_unavailable`        | `503` with `code: ledger_unavailable`                                      |
| `concurrency_conflict`      | `409` with `code: concurrency_conflict`                                    |
| `request_timeouts`          | No answer within `REQUEST_TIMEOUT` (status 0, k6 error `1050`)             |
| `server_errors`             | Any other `5xx`                                                            |
| `other_errors`              | Anything else (other `4xx`, connection errors)                             |

k6's `dropped_iterations` comes from the executor with the `scenario` tag only, so the dropped iterations of a stage
are estimated as `rate × STAGE_DURATION − started`. At each jump k6 may schedule one iteration less than that, so the
estimate is shown as `0` when k6's own total (printed below the table) is `0`, and otherwise it may be a few iterations
high. Dropped iterations mean the rate was not held, and the peak VUs say why: below `MAX_VUS`, k6 itself could not
keep up (it was initializing VUs beyond `VUS`, when the peak is above `VUS`, or it ran out of CPU); at `MAX_VUS`, the
platform was so slow that the VUs ran out.

**Thresholds.** Crossing them is the goal, so they do not fail or abort the run. Each stage is judged in the summary
against the thresholds of `authorize.js`: p95 < 250 ms, p99 < 500 ms and `http_req_failed` < 1%. The summary prints
the first stage over each threshold and the **knee**: the highest stage before the first one over any threshold
(`none` when the first stage already crosses one). The thresholds in `options` are only the never-failing `>=0` kind,
so that k6 prints the per-stage sub-metrics, plus two that fail the run: `http_reqs{scenario:stress}` `count>0` (a
broken script) and `platform_recovered` `rate==1` (below).

**Recovery.** After the last stage the `teardown` sends `POST /cards` (Authorization → Ledger) one at a time, until
`RECOVERY_PROBES` in a row answer `201` or `RECOVERY_TIMEOUT` runs out, and records the time until the first of them
(`recovery_duration`) and the failed probes (`recovery_probes_failed`, tagged `status` and `code`). The time is
measured from the start of the teardown, which k6 runs only after the in-flight iterations of the last stage have
drained (up to `REQUEST_TIMEOUT`), not from the end of the last stage. The stress leaves the Ledger client's circuit
breaker open, and it does not move to half-open by itself: with Polly the first request after the 5 s break is the
trial, and concurrent requests are rejected with `503 ledger_unavailable` until it finishes, so without traffic the
breaker stays open indefinitely. Without the teardown, a `k6-smoke` started about 90 s after the stress failed its
setup: of its two concurrent `POST /cards` one passed and the other got `503`. That is a platform finding for the
report: after an overload, a client's first burst of concurrent requests loses all but one of them, however long after
it comes. With the teardown, the probes close the circuit, and a platform that does not answer within
`RECOVERY_TIMEOUT` fails the run with `99`.

The per-stage results also go to the JSON file, under `stress` (`stages`, `firstFailing`, `knee`, `droppedTotal`,
`recovered`, …), for the report of the results. A stage that started no iteration (an interrupted run) is not judged:
k6 reports p95 `0` and rate `0` for its empty sub-metrics, so the table shows `n/a` in the three threshold columns
(its p50/p95/p99/max, failed % and peak VUs still print as zeros), its `passes` and `withinThresholds` are `null`, and
it counts for neither `firstFailing` nor the knee.

### Reading the summary

From the last run at the defaults (Debug build), which exited with `0`; a `k6-smoke` started right after it passed:

```
Stress (stages of 60s, warm-up 10s at 25/s, request timeout 10s, 8000 cards, 10 merchants)
  stage  target/s  achieved/s  dropped  approved/s  p50 ms  p95 ms  p99 ms  max ms  failed    503  409  timeout  5xx  other  blocked  peak VUs  p95<250  p99<500  failed<1%
    025        25       25.00        0       24.93      15     388     609     933   0.27%      0    4        0    0      0        0        22     FAIL     FAIL         ok
    050        50       50.00        0       48.22      12     442     658     879   3.57%      0  107        0    0      0        0        31     FAIL     FAIL       FAIL
    100       100       99.98        1       66.30      12    2026    2498    3598  33.69%   1607  414        0    0      0        0       283     FAIL     FAIL       FAIL
    200       200      199.98        1       13.45      12    2009    2638    7101  93.27%  11104   88        0    0      0        0       517     FAIL     FAIL       FAIL
    400       400      392.77      434        1.28    1261    5004    6836   10036  99.67%  23482    3        4    0      0        0      2187     FAIL     FAIL       FAIL
  first stage over p95 < 250 ms: 25/s, p99 < 500 ms: 25/s, http_req_failed < 1%: 50/s
  highest stage within every threshold (the knee): none
  dropped iterations: 434 in k6's count (warm-up included)
  VUs: peak active 2187, allocated 2188 (2000 preallocated, MAX_VUS 4000)
  recovery:    answering 3.0s after the teardown started (3 failed probes of POST /cards)
  pool setup:  176.2s
```

The teardown logged `Platform answering 3.0s after the teardown started. Failed probes: 3 x 503 ledger_unavailable.`
In this run the first stage already crosses the latency thresholds, but the 25/s stage was noisy across runs: p95 119
ms (within every threshold) in a first run, interrupted during the 50/s stage, with 800 preallocated VUs; 287 ms in a
run with 800 VUs; about 390 ms in the two runs with 2000 VUs. At 20/s, `idempotency.js` stayed within every threshold
(first request p95 147 ms, p99 272 ms), and so did a short stress with `STAGES=5,10,20` (10 s stages). `lifecycle.js`
at 20 cycles/s crossed its thresholds (authorize p95 390.1 ms, p99 564.0 ms, capture 1.52% failed), but it sends about
two writes per cycle, so it is not directly comparable. So the knee is around 20 to 25/s in Debug on this machine,
with a caveat: the 20/s evidence comes from smaller pools (400 cards) and short stages, not from runs after an
8000-card setup. Likely confounders: the 25/s stage runs right after a 3-minute setup (warm-up), the runs were
consecutive on the same Postgres volume, 2000 preallocated VUs took about 2.4 GB on the same machine, and the build is
Debug. Lower stages, e.g.
`STAGES=10,15,20,25,30,40`, locate it. From 100/s on the platform fails mostly with `503 ledger_unavailable`,
in bursts as the Ledger client's circuit breaker opens, and the approved purchases per second fall as the rate goes up
(66/s at 100/s, 13/s at 200/s, about 1/s at 400/s); the `409`s of the hot `holds` account peak at 50 to 100/s and fall
when the breaker keeps the requests from the Ledger. The 434 dropped iterations of the 400/s stage are k6's: the
latency there (p95 5 s) needed 2187 VUs, more than the 2000 preallocated, and k6 dropped iterations while it
initialized the rest; the `1` of the 100 and 200 stages is the rounding at the jumps. From 50/s up, the three complete
runs at the default stages (one with `VUS=800`, two with the default 2000) gave the same picture, with the 400/s
stage's p95 between 2.9 s and 7.3 s.

## Adding a scenario

Write the script in this folder, export `handleSummary = summaryFor('<scenario>')` from `lib/summary.js` (a second
argument, `report(data)`, returns text printed after k6's summary), and add one line to `AppHost.cs`: `AddK6Scenario("k6-<scenario>", "<scenario>.js");`.
