# Load tests

This document publishes the results of the four k6 scenarios of [`load-tests/`](../load-tests/README.md)
([ADR 0014](adr/0014-load-test-the-platform-with-k6-run-from-the-aspire-apphost.md)), run against the whole platform
(Authorization API, Ledger API, Fraud Worker, PostgreSQL and Kafka) as the Aspire AppHost runs it locally, with the
services built in **Release**. Every scenario ran at its defaults **3 times, each on a clean database**, on
2026-12-23. The numbers come from the JSON summary that each run writes to `load-tests/results/` (its
`handleSummary`), and every run used is listed by file name. The runs are not versioned (`load-tests/results/` is
ignored by git).

In short, on this machine:

- **Constant-rate authorization, 50/s:** k6 held the rate (50.01/s, 0 dropped iterations), but the run **violated all
  four thresholds in all three runs**: p95 468.2 ms (limit 250), p99 681.4 ms (limit 500), 2.70% failed (limit 1%) and
  97.30% of the checks passed (limit 99%), median of 3. The median request took 11.4 ms; every failure was a
  `409 concurrency_conflict` from the Ledger (162 of 6,001), from the contention on the hot `holds` account (see
  [Findings](#findings)).
- **Full cycle, 20 cycles/s:** failures stayed under 1% at every step and the balances of the 5 sampled merchants
  matched their captures exactly in all three runs, but the p95 of every step (304–319 ms, the range of the per-step
  medians) **violated the 250 ms threshold** in every run, and the p99 **violated the 500 ms threshold** in every run
  for capture (authorize in 2 of 3 runs, void in 1 of 3; medians: authorize 511.8 ms, capture 507.4 ms, void
  462.0 ms). 13 to 16 captures or voids per run failed with `409` and left their hold pending.
- **Idempotent retries, 20 purchases/s:** **every threshold passed in all three runs**. Zero divergent keys, one hold
  per key (the 20 sampled cards were debited exactly once per approved key), and the 539 concurrent retries that
  raced the first request got `409 idempotency_request_in_progress` and then the stored answer, as ADR 0008 says. A
  sequential replay took 4.1 ms at the median against 14.4 ms for a new purchase (p95 49.0 ms against 137.4 ms).
- **Stress:** the highest stage within every threshold (the knee) was **25/s in all three runs** (p95 189.8 ms, 0%
  failed); from 50/s every threshold failed, first by `409`s and latency, then, from 200/s, by bursts of
  `503 ledger_unavailable` as the Ledger client's circuit breaker opened: approved purchases fell from 87.9/s at
  100/s to 18.5/s at 200/s and 0.4/s at 400/s. An extra run with lower stages put the edge between 20/s (within) and
  25/s (p95 252.8 ms).
- **After an overload the circuit breaker stays open while there is no traffic**, so a client's first burst of
  concurrent requests loses all but one of them, however long after it comes (see
  [Findings](#findings)). The stress teardown closes it; the `k6-smoke` started right after every stress passed.
- The Release build barely changed the hot path: at 50/s the authorization p95 was 468.2 ms against 475.7 ms in an
  earlier Debug run, consistent with a limit set by the contention on hot accounts rather than by the services' code.

## Environment

| | |
|---|---|
| Machine | MacBook Air (Mac16,12), Apple M4, 10 cores (4 performance, 6 efficiency), 16 GB RAM, internal SSD, on AC power |
| Operating system | macOS 27.0.1 (26A434) |
| .NET | SDK 10.0.403, runtime Microsoft.NETCore.App 10.0.14; services built and run in **Release** (below) |
| Aspire | CLI 17.0.0, `Aspire.Hosting.*` 17.0.0, the platform's AppHost (`src/CardPlatform.AppHost`), `Development` environment |
| Container runtime | OrbStack 2.2.5 (Docker Engine 29.8.2); its Linux VM is limited to 10 CPUs and 8,192 MiB of memory, and no container has a CPU or memory limit of its own |
| PostgreSQL | 18.6 (image `postgres:18.6`, Debian, aarch64), default configuration: `shared_buffers` 128 MB, `work_mem` 4 MB, `max_connections` 100; one server with the three databases `ledgerdb`, `authorizationdb`, `frauddb` |
| Kafka | Confluent Platform 8.4.0 (image `confluentinc/confluent-local:8.4.0`, one KRaft broker, Kafka `8.4.0-ccs`), plus Kafka UI (`kafbat/kafka-ui:v1.5.0`) |
| k6 | image `grafana/k6:2.4.0` (`sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276`, arm64) |
| Placement | all on the same machine: the three services as host processes (macOS), PostgreSQL, Kafka and k6 in containers in the OrbStack VM; k6 reaches the APIs through `aspire.dev.internal` |

**Release.** `aspire run` (and `dotnet run`, which hands over to it) starts the AppHost from `bin/Debug`, and Aspire
builds and runs the services in the configuration of the AppHost's own assembly (its `AppHost:BuildConfiguration`), so
they run in Debug whatever `-c` says. The platform was therefore started with the CLI hand-over turned off, which runs
the Release AppHost itself: `ASPIRE_SUPPRESS_CLI_RUN_HOOK=true dotnet run -c Release --no-build --project
src/CardPlatform.AppHost` (see [How to reproduce](#how-to-reproduce); the measured runs started the same
`bin/Release/net10.0/CardPlatform.AppHost` executable directly, with the environment of its `https` launch profile and
the paths of the Aspire CLI's orchestrator and dashboard). Before every run, `aspire describe <service> --format Json`
reported for `ledger-api`, `authorization-api` and `fraud-worker` `"project.configuration": "Release"` and an
`executable.path` in `bin/Release/net10.0/` (for example
`src/CardPlatform.Ledger.Api/bin/Release/net10.0/CardPlatform.Ledger.Api`).

## Data

Each run creates its own data through the public APIs in k6's `setup` (`lib/pool.js`): one settlement account, 10
merchant accounts, the cards (`POST /cards`) and one top-up per card from the settlement account. Every purchase is
**10.00 BRL**. The pool is sized so the fraud rules (ADR 0012) never fire: `ceil(rate × 60 / 3)` cards, used in turn
(at most 3 purchases a card a minute), and every purchase of a card has the same amount. Each card is loaded with
twice what its purchases need.

| Scenario | Rate | Cards | Merchants | Card balance | Pool setup (median) |
|---|---|---|---|---|---|
| `authorize.js` | 50 purchases/s | 1,000 | 10 | 140 BRL | 20.7 s |
| `lifecycle.js` | 20 cycles/s | 400 | 10 | 140 BRL | 8.5 s |
| `idempotency.js` | 20 purchases/s (keys) | 400 | 10 | 140 BRL | 8.0 s |
| `stress.js` | up to 400 purchases/s | 8,000 | 10 | 120 BRL | 170.0 s |

The setup time grows with the cards because every top-up debits the one settlement account: the top-ups go 4 at a
time and a `409 concurrency_conflict` on that account is retried. 8,000 cards took 170 s in Release, about what they
took in Debug (176 s).

No purchase in any run was declined: **0 `card_blocked`**, 0 `insufficient_funds`, 0 `currency_mismatch`.

## Methodology

- **Clean database.** Before every run the AppHost was stopped (`aspire stop`), the two data volumes it mounts were
  deleted (`cardplatform.apphost-31c062a9c3-postgres-data` and `cardplatform.apphost-31c062a9c3-kafka-data`, read from
  `aspire describe postgres` / `kafka`, and checked with `docker inspect` on the running containers), and the AppHost
  was started again in Release, so the services' migrations recreated empty databases and Kafka started with no topic
  data. Each run is therefore one scenario on a fresh platform.
- **Runs.** Three rounds, each running the four scenarios in the order `k6-authorize`, `k6-lifecycle`,
  `k6-idempotency`, `k6-stress`, each on its own clean platform, so the scenarios are interleaved. After each stress,
  `k6-smoke` ran on the same platform. Every scenario ran at its defaults (no `LoadTests__*` setting), with the
  scripts' own warm-up: 15 s at the scenario's rate for `authorize`, `lifecycle` and `idempotency` (a k6 scenario of its
  own, left out of the thresholds), 10 s at 25/s before the first stage of the stress. Nothing else heavy ran on the
  machine. From round 2 on, the macOS sleep was prevented with `caffeinate`; round 1 ran without it, and its stress
  run was interrupted by a sleep, discarded and repeated; the power log shows no sleep during the other runs (see
  [Discarded and extra runs](#discarded-and-extra-runs)).
- **Defaults.** `authorize.js`: 50/s for 2 min. `lifecycle.js`: 20 cycles/s for 2 min, pause 0.5 s between the
  authorization and its capture (80%) or void (20%). `idempotency.js`: 20 purchases/s for 2 min, 30% of them sent again
  with the same `Idempotency-Key` (half after the first answer, half concurrently with it; half of them sent 3 times).
  `stress.js`: stages of 25, 50, 100, 200 and 400/s, 60 s each, request timeout 10 s, 2,000 VUs preallocated and at most
  4,000.
- **Where the numbers come from.** Each run's JSON file (k6's summary data, plus the scripts' own keys):
  - latency and errors of the measured phase only, from the sub-metrics with the scenario's tag:
    `http_req_duration{scenario:authorize}` (`med`, `p(95)`, `p(99)`, `max`), `http_req_failed{scenario:authorize}`
    (`rate`), `checks{scenario:authorize}`; per step for the lifecycle
    (`http_req_duration{scenario:lifecycle,step:capture}`, …); per attempt and mode for the idempotency
    (`http_req_duration{scenario:idempotency,attempt:retry,mode:sequential}`, …); per stage for the stress (the
    `stress` key the script adds, built from the `stage:<rate>` sub-metrics);
  - the achieved rate as the measured scenario's iterations (`iterations{scenario:<name>}`) divided by the configured
    duration (`setup_data.sizing.durationSeconds`), as the scripts' own report does. The per-second rates that k6
    stores next to each counter divide by the whole run, setup and warm-up included, and are not used;
  - the counters (`authorizations_approved`, `concurrency_conflict`, `ledger_unavailable`, …); a counter that never
    counted is absent from the JSON and is read as 0;
  - the thresholds' results (`thresholds.<expression>.ok`) and the exit code shown by `aspire describe <resource>`
    (`Exited (exit code: 99)` when a threshold is crossed).
- **Which thresholds count.** Only the scenario's real thresholds are reported below. The scripts also declare
  thresholds such as `count>=0`, `rate>=0`, `max>=0` or `value>=0` only so that k6 keeps tagged sub-metrics in its
  summary; they can never fail and are not counted as passed thresholds.
- **Median.** Each metric's median over the three runs is published on its own, so the medians of one row may come
  from different runs; for the stress, the median is per stage and per metric. The individual runs follow each table.

The runs used (date 2026-12-23, UTC times; files in `load-tests/results/`):

| Round | `k6-authorize` | `k6-lifecycle` | `k6-idempotency` | `k6-stress` (then `k6-smoke`) |
|---|---|---|---|---|
| 1 | `authorize-2026-12-23T10-47-45-932Z.json`, exit 99 | `lifecycle-2026-12-23T10-51-12-146Z.json`, exit 99 | `idempotency-2026-12-23T10-54-06-252Z.json`, exit 0 | `stress-2026-12-23T11-55-54-027Z.json`, exit 0 (`smoke-2026-12-23T11-56-13-137Z.json`, exit 0) |
| 2 | `authorize-2026-12-23T11-12-34-389Z.json`, exit 99 | `lifecycle-2026-12-23T11-15-46-580Z.json`, exit 99 | `idempotency-2026-12-23T11-19-02-367Z.json`, exit 0 | `stress-2026-12-23T11-27-46-528Z.json`, exit 0 (`smoke-2026-12-23T11-28-05-538Z.json`, exit 0) |
| 3 | `authorize-2026-12-23T11-31-22-919Z.json`, exit 99 | `lifecycle-2026-12-23T11-34-22-607Z.json`, exit 99 | `idempotency-2026-12-23T11-37-33-342Z.json`, exit 0 | `stress-2026-12-23T11-46-21-803Z.json`, exit 0 (`smoke-2026-12-23T11-46-40-511Z.json`, exit 0) |

The stress of round 1 is the repeat run of 11:47–11:56, made after the rest because the first one was discarded.

## Results

### Constant-rate authorization (`authorize.js`)

Median of 3 runs, 50 purchases/s for 120 s after a 15 s warm-up, 1,000 cards:

| Achieved | Dropped | p50 | p95 | p99 | Max | Failed | Checks | Approved | `409 concurrency_conflict` | `503 ledger_unavailable` |
|---|---|---|---|---|---|---|---|---|---|---|
| 50.01/s (6,001 iterations) | 0 | 11.4 ms | 468.2 ms | 681.4 ms | 1,156.3 ms | 2.70% | 97.30% | 5,839 | 162 | 0 |

| Threshold (`{scenario:authorize}`) | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| `http_req_duration` p95 < 250 ms | **violated** | **violated** | **violated** |
| `http_req_duration` p99 < 500 ms | **violated** | **violated** | **violated** |
| `http_req_failed` < 1% | **violated** | **violated** | **violated** |
| `checks` > 99% | **violated** | **violated** | **violated** |

Individual runs:

| Run | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Failed | Checks | Approved | `409` | Pool setup |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 11.2 | 503.8 | 737.7 | 1326.4 | 3.12% | 96.88% | 5814 | 187 | 19.6 s |
| 2 | 11.4 | 468.2 | 652.9 | 921.9 | 2.62% | 97.38% | 5844 | 157 | 20.8 s |
| 3 | 11.4 | 453.9 | 681.4 | 1156.3 | 2.70% | 97.30% | 5839 | 162 | 20.7 s |

Every failed request is a `409 concurrency_conflict` (187, 157 and 162 failures for 187, 157 and 162 conflicts), and
every one of them also fails its three checks, so the checks rate follows the failure rate. No `503`, no decline, no
dropped iteration: the platform answered every purchase at the rate, but 2.7% of them lost the race for the `holds`
account after the Ledger's retries. The distribution is wide: half of the requests take about 11 ms, while p95 is 40
times that.

### Full cycle (`lifecycle.js`)

Median of 3 runs, 20 cycles/s for 120 s after a 15 s warm-up, 400 cards, 20% voids:

| Step | Requests | p50 | p95 | p99 | Max | Failed | `409` | `503` |
|---|---|---|---|---|---|---|---|---|
| authorize | 2,401 | 12.0 ms | 318.7 ms | 511.8 ms | 968.5 ms | 0.33% | 8 | 0 |
| capture | 1,915 | 8.6 ms | 308.1 ms | 507.4 ms | 904.2 ms | 0.68% | 13 | 0 |
| void | 478 | 8.7 ms | 304.0 ms | 462.0 ms | 709.6 ms | 0.21% | 1 | 0 |

Achieved 20.01 cycles/s (2,401 iterations, 0 dropped); 2,393 approved, 0 declined; 1,901 captured and 478 voided
(20.1% voids); 0 `hold_not_pending`; checks 99.54%; 5,375 events expected on the `authorizations` topic (all phases;
not compared with the topic's offsets in these runs).

| Threshold (`{scenario:lifecycle,step:<step>}`) | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| authorize: p95 < 250 ms / p99 < 500 ms / failed < 1% | **violated** / passed / passed | **violated** / **violated** / passed | **violated** / **violated** / passed |
| capture: p95 < 250 ms / p99 < 500 ms / failed < 1% | **violated** / **violated** / passed | **violated** / **violated** / passed | **violated** / **violated** / passed |
| void: p95 < 250 ms / p99 < 500 ms / failed < 1% | **violated** / passed / passed | **violated** / passed / passed | **violated** / **violated** / passed |
| `merchant_balance_diff{merchant:0..4}` == 0 | passed | passed | passed |

Every run exited with `99`. The balance check (`balance_check` in the JSON) **passed in every run**: the balances of
merchants 0 to 4 equalled their `200 captured` answers × 10 BRL (for example 2,100 BRL for 210 captures in run 1), with
no capture of unknown outcome, so the comparison was exact. The path where a mismatch or an unknown outcome makes the
run exit `99` through `merchant_balance_diff` was not exercised.

Individual runs (latency in ms, p95 / p99):

| Run | authorize | capture | void | Failed (authorize / capture / void) | `409` (authorize / capture / void) | Approved | Captured / voided | Pool setup |
|---|---|---|---|---|---|---|---|---|
| 1 | 318.7 / 486.0 | 309.3 / 507.4 | 304.0 / 455.8 | 0.25% / 0.73% / 0.42% | 6 / 14 / 2 | 2395 | 1901 / 478 | 8.5 s |
| 2 | 296.5 / 511.8 | 308.1 / 510.4 | 293.1 / 462.0 | 0.33% / 0.63% / 0.21% | 8 / 12 / 1 | 2393 | 1906 / 474 | 8.5 s |
| 3 | 330.1 / 537.6 | 304.6 / 501.4 | 347.6 / 517.6 | 0.50% / 0.68% / 0.00% | 12 / 13 / 0 | 2388 | 1897 / 478 | 9.0 s |

### Idempotent retries (`idempotency.js`)

Median of 3 runs, 20 purchases (keys)/s for 120 s after a 15 s warm-up, 400 cards: 2,401 keys (1,680 single, 361
sequential, 360 concurrent), 4,019 requests.

| Requests | Count | p50 | p95 | p99 | Max |
|---|---|---|---|---|---|
| first request of a key (`attempt:first`) | 2,401 | 13.8 ms | 130.6 ms | 249.5 ms | 401.7 ms |
| retry (`attempt:retry`), all | 1,618 | 5.2 ms | 76.3 ms | 201.4 ms | 370.9 ms |
| **sequential retry** (`attempt:retry,mode:sequential`) | | **4.1 ms** | **49.0 ms** | 190.2 ms | 307.0 ms |
| concurrent retry (`attempt:retry,mode:concurrent`) | | 5.9 ms | 83.0 ms | 201.5 ms | 370.9 ms |
| **new purchase, no retry** (`attempt:first,mode:single`) | 1,680 | **14.4 ms** | **137.4 ms** | 257.0 ms | 401.7 ms |

`attempt:retry` mixes sequential replays, the quick `409 idempotency_request_in_progress` answers of the concurrent
mode and the requests sent again after them, so the clean comparison is a **sequential retry against a single-mode
first request**: a replay is answered from `idempotency_keys` without calling the Ledger, and cost about 3.5 times less
at the median (4.1 ms against 14.4 ms) and 2.8 times less at p95 (49.0 ms against 137.4 ms). At p99 the two are close
(190.2 ms against 257.0 ms).

| Outcome | Median | Runs 1 / 2 / 3 |
|---|---|---|
| divergent keys (all phases) | 0 | 0 / 0 / 0 |
| `409 idempotency_request_in_progress` | 539 (all concurrent) | 539 / 539 / 539 |
| still in progress after 20 attempts | 0 | 0 / 0 / 0 |
| reprocessed after a failure | 0 | 0 / 0 / 0 |
| approved keys | 2,400 | 2,401 / 2,400 / 2,400 |
| `409 concurrency_conflict` | 0 | 0 / 1 / 0 |
| `503 ledger_unavailable` | 0 | 0 / 0 / 0 |
| `authorize_failed` (non-`201` except `409` in progress) | 0.00% | 0.00% / 0.02% / 0.00% |
| `http_req_failed` single / sequential / concurrent | 0.00% / 0.00% / 37.48% | single 0.00% / 0.06% / 0.00% |
| checks | 100.00% | 100.00% / 99.97% / 100.00% |
| balance check of 20 cards | passed | passed / passed / passed |
| pool setup | 8.0 s | 8.0 s / 7.9 s / 8.5 s |

(The concurrent mode's 37.48% is its 539 `409 in progress` answers out of 1,438 requests; no threshold applies to it.)
Run 3 started 2,400 iterations, one fewer than the other runs (the same happened in run 3 of the full cycle).

| Threshold | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| `http_req_duration{…,attempt:first}` p95 < 250 ms / p99 < 500 ms | passed / passed | passed / passed | passed / passed |
| `http_req_duration{…,attempt:retry}` p95 < 250 ms / p99 < 500 ms | passed / passed | passed / passed | passed / passed |
| `authorize_failed{scenario:idempotency}` < 1% | passed | passed | passed |
| `http_req_failed{…,mode:single}` < 1% and `{…,mode:sequential}` < 1% | passed | passed | passed |
| `checks{scenario:idempotency}` > 99% | passed | passed | passed |
| `idempotency_divergent` == 0 | passed | passed | passed |
| `card_balance_diff{card:0..19}` == 0 | passed | passed | passed |

Every run exited with `0`. Individual latency (p50 / p95 / p99, ms): first request 13.8 / 130.6 / 238.7, 13.8 / 120.7 /
249.5, 14.4 / 157.0 / 344.4; sequential retry 4.2 / 49.0 / 201.4, 4.1 / 10.3 / 190.2, 4.1 / 66.8 / 186.8; single
first 14.4 / 137.4 / 234.4, 14.2 / 118.1 / 257.0, 15.1 / 165.3 / 345.1.

### Stress (`stress.js`)

Median of 3 runs per stage, 8,000 cards, stages of 60 s after a 10 s warm-up at 25/s, request timeout 10 s:

| Stage | Achieved | Dropped (estimate) | Approved/s | p50 | p95 | p99 | Max | Failed | `503` | `409` | Timeouts | Other | Peak VUs | Within thresholds |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 25/s | 25.00/s | 0 | 25.00 | 14.8 ms | 189.8 ms | 336.4 ms | 452.5 ms | 0.00% | 0 | 0 | 0 | 0 | 11 | yes (3 of 3 runs) |
| 50/s | 49.98/s | 0 | 48.42 | 13.2 ms | 496.0 ms | 654.8 ms | 939.5 ms | 3.13% | 0 | 94 | 0 | 0 | 37 | no (0 of 3) |
| 100/s | 99.98/s | 1 | 87.85 | 16.7 ms | 470.0 ms | 733.2 ms | 1,600.0 ms | 12.14% | 0 | 718 | 0 | 0 | 76 | no (0 of 3) |
| 200/s | 199.97/s | 2 | 18.48 | 37.8 ms | 2,209.4 ms | 3,769.7 ms | 10,006.6 ms | 90.76% | 10,422 | 460 | 7 | 0 | 485 | no (0 of 3) |
| 400/s | 365.88/s | 2,047 | 0.37 | 2,874.2 ms | 10,001.2 ms | 10,005.1 ms | 10,166.4 ms | 99.90% | 19,362 | 0 | 2,523 | 24 | 3,012 | no (0 of 3) |

In all three runs the first stage over each threshold (p95 < 250 ms, p99 < 500 ms, `http_req_failed` < 1%) was 50/s,
and **the knee was 25/s**. No `5xx` other than `503`, no decline. The only k6-native thresholds that can fail,
`http_reqs{scenario:stress}` `count>0` and `platform_recovered` `rate==1`, passed in every run, and every run exited
with `0` (the per-stage thresholds are judged in the summary, not by k6).

Individual runs:

| Run (file) | Knee | p95 at 25 / 50 / 100 / 200 / 400 (ms) | Failed at 50 / 100 / 200 / 400 | Approved/s at 100 / 200 / 400 | `503` at 100 / 200 / 400 | Dropped (k6 total) | Peak VUs | Recovery | Pool setup |
|---|---|---|---|---|---|---|---|---|---|
| 1 (`stress-…T11-55-54-027Z`) | 25/s | 174.7 / 504.5 / 623.6 / 2209.4 / 10003.2 | 2.57% / 21.49% / 92.44% / 99.90% | 78.50 / 15.12 / 0.37 | 749 / 10858 / 15295 | 2717 | 3156 | 1.0 s, 1 failed probe | 171.8 s |
| 2 (`stress-…T11-27-46-528Z`) | 25/s | 205.2 / 484.7 / 442.9 / 1907.3 / 10001.2 | 3.70% / 11.97% / 89.35% / 99.91% | 88.02 / 21.30 / 0.32 | 0 / 10239 / 19362 | 2044 | 3012 | 1.0 s, 1 failed probe | 170.0 s |
| 3 (`stress-…T11-46-21-803Z`) | 25/s | 189.8 / 496.0 / 470.0 / 2500.6 / 3481.1 | 3.13% / 12.14% / 90.76% / 99.68% | 87.85 / 18.48 / 1.27 | 0 / 10422 / 23908 | 0 | 1662 | 2.0 s, 2 failed probes | 170.0 s |

**How it degraded past the knee:**

- **50 and 100/s: contention.** k6 held the rate and the platform answered, but `409 concurrency_conflict` grew with
  the rate (94 at 50/s, 718 at 100/s, median) and the tail with it: p95 about 0.5 s at both stages while p50 stayed at
  13–17 ms. Approved purchases still grew (48.4/s, 87.9/s).
- **200/s: the circuit breaker.** The Ledger slowed past the client's budget (ADR 0009: 1 s per attempt, 2 s in all),
  the breaker of the Authorization's Ledger client opened, and the platform failed fast in bursts of
  `503 ledger_unavailable` (10,422 at the median, 87% of the stage's requests); p95 2.2 s sits at the 2 s budget.
  Approved purchases fell to 18.5/s, a fifth of the 100/s stage. The `409`s fell too (460), because the open breaker
  kept requests from reaching the Ledger. In run 1 the breaker already opened during the 100/s stage (749 `503`), which
  is why that run's 100/s failure rate is 21.49%.
- **400/s: collapse.** 99.9% of the requests failed, 0.4 approved/s. The latency reached k6's 10 s timeout (p95 10.0 s
  in two runs; 3.5 s in run 3) and some connections were dropped (`other`: `EOF` and connection resets, 24 at the
  median). In two runs k6 itself also fell short of the rate: the stage needed 3,012 and 3,156 VUs, more than the 2,000
  preallocated, and the executor dropped 2,044 and 2,717 iterations while it initialized the rest. Those drops are
  k6-side, not platform answers; run 3 needed 1,662 VUs and dropped none. The `1`s and `2`s of the 100 and 200 stages
  are the rounding at the jumps.
- **After the last stage** the teardown's probes (`POST /cards`) got 1 or 2 `503 ledger_unavailable` before the
  platform answered (1.0 to 2.0 s after the teardown started), and the `k6-smoke` started right after passed every
  check in all three runs.

### Discarded and extra runs

- **Discarded:** the first stress of round 1, `stress-2026-12-23T11-08-42-580Z.json` (its smoke
  `smoke-2026-12-23T11-09-00-384Z.json`), ran while the Mac went to sleep (the power log shows sleep from 10:58:31 to
  11:04:55 UTC, from the end of the 25/s stage on): the 50/s stage achieved 15/s with a max latency of 350 s, the 100
  and 200/s stages started no iteration, and the 400/s stage started 719/s. It was replaced by the repeat run listed
  above. `caffeinate` kept the machine awake from round 2 on: it was started about two minutes into round 2's authorize
  run, and the machine did not sleep in that gap. The other scenarios of round 1 ran before the sleep.
- **Extra, lower stages** (`LoadTests__STAGES=10,15,20,25,30,40`, otherwise the defaults; one run on a clean
  database, `stress-2026-12-23T12-03-27-581Z.json`, exit 0, then `smoke-2026-12-23T12-03-38-937Z.json`, exit 0; 800
  cards, set up in 16.5 s). Not part of the medians above:

  | Stage | Approved/s | p50 | p95 | p99 | Max | Failed | `409` | Within thresholds |
  |---|---|---|---|---|---|---|---|---|
  | 10/s | 10.00 | 21.7 ms | 31.7 ms | 34.0 ms | 44.5 ms | 0.00% | 0 | yes |
  | 15/s | 15.00 | 18.3 ms | 30.7 ms | 34.0 ms | 96.2 ms | 0.00% | 0 | yes |
  | 20/s | 20.00 | 15.3 ms | 63.2 ms | 203.9 ms | 343.1 ms | 0.00% | 0 | yes |
  | 25/s | 24.98 | 13.1 ms | 252.8 ms | 352.3 ms | 447.7 ms | 0.07% | 1 | no (p95) |
  | 30/s | 29.95 | 12.6 ms | 322.1 ms | 439.6 ms | 759.7 ms | 0.17% | 3 | no (p95) |
  | 40/s | 39.38 | 12.7 ms | 509.5 ms | 669.3 ms | 950.7 ms | 1.54% | 37 | no |

  Here the knee was 20/s: 25/s missed the p95 threshold by 2.8 ms, after three minutes of load at 10 to 20/s. So on
  this machine the edge sits at about 25/s: within every threshold in the three default runs (p95 175–205 ms), just
  over it here. Up to 20/s the tail stays short (p95 31–63 ms); from 25/s p95 grows quickly while there are almost no
  `409`s left after the Ledger's retries (3 at 30/s), which points to the retries themselves as the cost (see
  [Findings](#findings)).

## Findings

- **Hot accounts are the bottleneck.** Every authorization places a hold, a transaction that writes the card and the
  single `holds` account of the currency (ADR 0007); every capture writes `holds` and the merchant's account. Both are
  updated under optimistic concurrency on `xmin` (ADR 0006): concurrent writers conflict, and the Ledger retries a
  conflict up to 3 times with jittered backoff of up to 50, 100 and 200 ms before answering `409 concurrency_conflict`.
  That matches what the runs show: a fast median (11–15 ms) with a tail of hundreds of milliseconds that appears with
  the rate (p95 63 ms at 20/s, 175–253 ms at 25/s, 454–505 ms at 50/s), `409`s that grow with the rate (162 per 2
  minutes at 50/s, 718 per minute at 100/s), while k6 held the rate with no dropped iteration up to 200/s. The cost of
  each retry was not measured on its own (the Ledger's retries are not exported as a metric); the backoff is the
  likely source of the tail. Release did not move it: at 50/s the authorization p95 was 468.2 ms here against 475.7 ms
  in the earlier Debug run of `load-tests/README.md`. ADR 0006 already names the alternatives for hot accounts
  (pessimistic locking, queueing writes per account, not updating platform balances synchronously); choosing one is a
  task of its own.
- **Captures and voids that fail leave holds pending.** In the full cycle, 13 to 16 captures or voids per run (0.6% of
  them) got `409 concurrency_conflict`; the script does not retry them, so those purchases stay `approved` with their
  hold pending and the money reserved on the card until a client repeats the capture or void, which ADR 0006 allows
  after a `409` and which is safe (ADR 0007, ADR 0009). These holds are left as a real client that gave up would leave
  them. The merchants' balances matched the confirmed captures exactly in every run, so no money was lost or counted
  twice.
- **Idempotency behaves as ADR 0008 says.** Replays returned the first answer byte for byte (status, body and
  `Location`), concurrent requests with the same key got `409 idempotency_request_in_progress` until the first one
  finished (539 per run, none left in progress after 20 attempts), no key diverged, and the 20 sampled cards were
  debited once per approved key, never per request: one hold per key. No failure was followed by a reprocessing in
  these runs (the single `409 concurrency_conflict` of run 2 was a single-mode purchase, which is not retried). The
  Debug run at 50/s recorded in `load-tests/README.md` did exercise it (51 keys reprocessed after a `409`, still 0
  divergent).
- **The circuit breaker stays open without traffic (known limitation).** The Authorization's Ledger client uses the
  standard resilience handler's circuit breaker with its defaults (ADR 0009, `LedgerRequestPolicy`): it opens when at
  least 10% of at least 100 calls in 30 s fail, for 5 s. Polly has no timer back to closed: after the 5 s break, the
  **next** request is the single half-open trial, and requests that arrive while it runs are rejected with
  `503 ledger_unavailable`. Without traffic the breaker therefore stays open indefinitely, and the first burst of
  concurrent requests after an overload loses all but one of them, however long after it comes. During the development
  of the stress, a `k6-smoke` started about 90 s after a stress without the teardown failed this way: of its two
  concurrent `POST /cards`, one passed and the other got `503`. In these runs the stress teardown (sequential probes
  until 3 in a row answer `201`) met 1 or 2 `503`s each time before the breaker closed, and the `k6-smoke` that followed
  passed. A possible task: amend ADR 0009 (e.g. a shorter break or a closing strategy that tolerates a burst, or
  answering the rejected half-open requests by waiting for the trial), and meanwhile have the pool setup retry a `503`
  as it retries a `409`.
- **Pool setup is serial on the settlement account.** Funding the cards takes about 21 ms a card (8,000 cards in
  170 s), the same in Release and Debug, because all the top-ups debit the one settlement account and go 4 at a time.
  It is outside the measured phases but makes a full stress take about 9 minutes.
- **No fraud rule fired.** The pools kept every card at 3 purchases a minute at most, and no run had a `card_blocked`
  decline, so the scenarios measured the approval path only (as ADR 0014 intends).

## Limitations

- **One machine, k6 included.** The services, PostgreSQL, Kafka and the k6 load generator share the same laptop (10
  cores, 16 GB) and compete for its CPU and memory; PostgreSQL and Kafka run in a Linux VM with their default
  configuration. At 400/s k6 used up to about 3,000 VUs on the same machine. The numbers are this machine's and this
  setup's, not a capacity of the platform elsewhere. The laptop has no fan; the scenarios were interleaved so that any
  throttling would affect them alike.
- **Aspire's local environment.** The services run as host processes under Aspire's orchestrator in the `Development`
  environment, with the OpenTelemetry exporters sending traces, metrics and logs to the Aspire dashboard during the
  load, and k6 reaches the APIs through OrbStack's network to the host. A production deployment (no dashboard,
  containers, a real network, tuned PostgreSQL) would change the latencies.
- **Another application was running.** An unrelated Aspire application stayed up during the runs with two idle
  containers (a PostgreSQL and an Ollama, together under 1% of a CPU when checked).
- **Three runs, short phases.** 2 minutes per scenario and 1 minute per stress stage, three runs each; the stress
  medians mix runs in which the breaker opened at different stages (run 1 already at 100/s). The 25/s edge of the
  stress was within the thresholds in three runs and just over them in a fourth with different stages.
- **Clean, small databases.** Every run started on empty databases, so the tables held only the run's own data; how
  the platform behaves with months of history in `ledgerdb` and `authorizationdb` (e.g. the `idempotency_keys` table,
  which is not cleaned up yet) was not measured.
- **What is not measured:** the services' and the database's CPU and memory, the Ledger's internal retries, the
  outbox lag and the events on Kafka (the lifecycle counts the events it expects, 5,363 to 5,376 per run, but they were
  not compared with the topic), and the time Aspire takes to start.

## How to reproduce

Prerequisites: the .NET 10 SDK, the [Aspire CLI](https://aspire.dev), Docker (or OrbStack), `jq`, internet access
for the k6 containers (the scripts download `k6-summary`), and about 1 h 15 min for three rounds. The commands work in
bash and zsh, from the root of a clone of the repository. On macOS, keep the machine awake for the whole series: first
run `caffeinate -dims -w $$ &` in the same shell, which keeps it awake until that shell exits (the measured runs did
this).

1. Build in Release and define three helpers: start the AppHost from its Release build (the variable stops
   `dotnet run` from handing over to the Aspire CLI, which would start the Debug build), wipe the platform's data, and
   run a k6 resource until it exits:

   ```bash
   dotnet build CardTransactionPlatform.slnx -c Release
   APPHOST=src/CardPlatform.AppHost/CardPlatform.AppHost.csproj
   start_platform() {
     mkdir -p load-tests/results
     ASPIRE_SUPPRESS_CLI_RUN_HOOK=true nohup dotnet run -c Release --no-build --project "$APPHOST" \
       > load-tests/results/apphost.log 2>&1 &
     until aspire wait authorization-api --apphost "$APPHOST" --timeout 300; do sleep 5; done
     aspire wait fraud-worker --apphost "$APPHOST" --timeout 300
   }
   clean_platform() {
     aspire stop --apphost "$APPHOST"
     for volume in "$PG_VOLUME" "$KAFKA_VOLUME"; do
       while docker volume inspect "$volume" > /dev/null 2>&1; do
         docker volume rm "$volume" > /dev/null 2>&1 || sleep 2
       done
     done
     start_platform
   }
   run_resource() {
     aspire resource "$1" start --apphost "$APPHOST"
     until aspire describe "$1" --apphost "$APPHOST" | grep -qE 'Exited|FailedToStart'; do sleep 10; done
     aspire describe "$1" --apphost "$APPHOST"
   }
   ```

   `clean_platform` retries the removal of each volume until the containers that `aspire stop` stopped are gone.
   `run_resource` waits until the resource has exited or failed to start (`FailedToStart`) and ends by printing its
   line, with `Exited (exit code: 0)` or `(exit code: 99)` when a threshold was crossed. These waits have no time
   limit: if `dotnet run` or `aspire resource … start` itself fails (e.g. a broken build, Docker not running), they
   never end; interrupt them with Ctrl-C.

2. Start the platform, check that the services run in Release, and read the names of the two data volumes it mounts
   (they contain a hash of the AppHost's path, so they differ between clones; delete only these two):

   ```bash
   start_platform
   aspire describe ledger-api --apphost "$APPHOST" --format Json \
     | jq -r '.resources[0].properties | ."project.configuration", ."executable.path"'
   PG_VOLUME=$(aspire describe postgres --apphost "$APPHOST" --format Json | jq -r '.resources[0].volumes[0].source')
   KAFKA_VOLUME=$(aspire describe kafka --apphost "$APPHOST" --format Json | jq -r '.resources[0].volumes[0].source')
   echo "$PG_VOLUME $KAFKA_VOLUME"
   ```

   The first command must print `Release` and a path in `bin/Release/net10.0/`; the same holds for `authorization-api`
   and `fraud-worker`.

3. Run the three rounds, each scenario on a clean platform and the smoke right after each stress:

   ```bash
   for round in 1 2 3; do
     for scenario in k6-authorize k6-lifecycle k6-idempotency k6-stress; do
       clean_platform
       run_resource "$scenario"
     done
     run_resource k6-smoke
   done
   aspire stop --apphost "$APPHOST"
   ```

   Each run writes `load-tests/results/<scenario>-<timestamp>.json`; `aspire logs <resource> --apphost "$APPHOST"`
   shows its console report before the next `clean_platform` stops the platform. For the extra run with lower stages,
   start the platform with `LoadTests__STAGES=10,15,20,25,30,40` in its environment (e.g.
   `export LoadTests__STAGES=10,15,20,25,30,40`, then `clean_platform` and `run_resource k6-stress`).

4. Compute the medians from the JSON files (the run's files only: move older ones away first). The constant-rate
   authorization:

   ```bash
   jq -s -c 'def median: sort | .[length / 2 | floor];
     def m($name; $stat): map(.metrics[$name].values[$stat] // 0) | median;
     {runs: length,
      achieved: (map(.metrics["iterations{scenario:authorize}"].values.count
        / .setup_data.sizing.durationSeconds) | median),
      p50: m("http_req_duration{scenario:authorize}"; "med"),
      p95: m("http_req_duration{scenario:authorize}"; "p(95)"),
      p99: m("http_req_duration{scenario:authorize}"; "p(99)"),
      failed: m("http_req_failed{scenario:authorize}"; "rate"),
      checks: m("checks{scenario:authorize}"; "rate"),
      conflicts: m("concurrency_conflict"; "count")}' load-tests/results/authorize-*.json
   ```

   The other scenarios read the same way, with the metric names of [Methodology](#methodology): for example
   `http_req_duration{scenario:lifecycle,step:capture}` and `balance_check.passed` for the full cycle,
   `http_req_duration{scenario:idempotency,attempt:retry,mode:sequential}` and `idempotency_divergent` for the
   retries. For the stress, the per-stage results are already in the file:

   ```bash
   jq -c '.stress | {knee, firstFailing, droppedTotal, recovered,
     stages: [.stages[] | {stage, achievedRate, approvedPerSecond, p95: .latencyMs.p95, failedRate,
       ledgerUnavailable, concurrencyConflict, withinThresholds}]}' load-tests/results/stress-*.json
   ```

The thresholds' results are under `.metrics[<name>].thresholds` in each file (`"ok": false` when crossed).
