# 14. Load test the platform with k6 run from the Aspire AppHost

**Status:** Accepted

## Context

The services are covered by unit and integration tests, and the Settlement Job has its own benchmark
([docs/benchmarks.md](../benchmarks.md), ADR 0013), but nothing says how the request path behaves under load: how many
authorizations per second the Authorization API sustains, what its latency is while the Ledger places and captures
holds (ADR 0007), what idempotent retries cost (ADR 0008) and where the platform saturates. This decision fixes how the
platform is load tested before the scripts are written: the tool, how it runs, the scenarios, the data and where the
numbers live.

Load tests are not a service. Like the Settlement Job, they stay outside the services' hexagonal layers (ADR 0004):
they only call the public HTTP APIs and never touch domain code.

## Decision

**Tool: k6.** The scripts are JavaScript, in a `load-tests/` folder at the root of the repository, one script per
scenario plus the shared code (setup of the data, checks, thresholds). k6 drives open-model load (a fixed arrival rate,
independent of how fast the system answers), which is what measures latency honestly near saturation, and writes a
summary and raw results as JSON.

**Execution: one `grafana/k6` container resource per scenario in the AppHost.** Each scenario is declared in
`CardPlatform.AppHost` as a container of the `grafana/k6` image that mounts `load-tests/` and runs its script, with
`.WithExplicitStart()`, as the `settlement-job` is: it is started on demand from the Aspire dashboard and never by
`dotnet run`. It references `authorization-api` and `ledger-api`, so their URLs reach the script through Aspire's
service discovery (environment variables), not hard-coded ports, and it waits for them. Nothing beyond the platform's
own prerequisites (ADR 0002: .NET and a container runtime) is needed: k6 does not have to be installed.

**Scenarios.**

- **Constant-rate authorization**: `POST /authorizations` at a fixed arrival rate for a fixed time, each with a new
  `Idempotency-Key`; the baseline latency and error rate of the hot path.
- **Full cycle**: authorize, then capture (`POST /authorizations/{id}/capture`) or void
  (`POST /authorizations/{id}/void`), so the Ledger's holds are placed and closed under load as in real traffic.
- **Idempotent retries**: part of the purchases are sent again with the same key and body, checking that the replay
  returns the first response once the first request has finished (while it is still in progress the replay gets
  `409` `idempotency_request_in_progress`) and measuring what a retry costs compared with a new purchase (ADR 0008).
- **Ramping stress**: the arrival rate rises in stages until the platform saturates (latency thresholds broken, errors
  or `503` `ledger_unavailable`, ADR 0009, or k6 unable to keep the rate), to find the knee and how it fails.

In every scenario, `409` `concurrency_conflict` from the Ledger (ADR 0006) is an expected failure mode, counted on its
own: the per-currency `holds` account (ADR 0007) and the merchant accounts are written by many purchases at once, and
the conflicts left after the Ledger's retries grow with the rate.

**Data: a pool of funded cards and of merchants, created through the APIs in k6's `setup`.** Before the load starts,
`setup` opens a settlement account and merchant accounts in the Ledger, creates cards with `POST /cards` and loads
each card's balance with a top-up through the Ledger, so the measured phase never runs out of funds. Nothing is
seeded in the databases directly: the data goes through the same invariants as production traffic. Every top-up debits
the one settlement account, so concurrent top-ups conflict on it (`409` `concurrency_conflict`): `setup` limits its
concurrency and retries a conflicting top-up. The pool is sized so the fraud rules (ADR 0012) never fire, since a
`FraudSuspected` blocks the card and turns the rest of its purchases into declines that would distort the results:

- **Velocity** (`Fraud:Rules:Velocity`, 5 approved purchases of a card in 1 minute): purchases are spread over enough
  cards that each card gets at most 3 approved purchases per minute, that is at least `rate × 60 / 3` cards for a rate
  of `rate` purchases per second, the card picked in turn rather than at random. 4 per minute is not safe: the window
  is `(t − 60 s, t]`, so the purchase 60 s earlier sits on its edge and latency jitter puts it inside about half the
  time, making the fifth.
- **Amount above average** (`Fraud:Rules:AmountAboveAverage`, more than 3 times the average after 5 purchases): every
  purchase of a card has the same amount, which can never exceed 3 times its own average.

The default limits of `Fraud:Rules` are kept, so the platform is measured as it is configured.

**Where it runs: only locally, on a machine described in the report.** The numbers are taken on one developer machine
with every service, PostgreSQL, Kafka and k6 on it, like the settlement benchmark; the report describes the machine
(CPU, memory, OS, container runtime) and the versions. Load tests do not run in CI: shared runners vary in hardware and
neighbours from run to run, so their numbers are not comparable with each other or with the published ones.

**Results.** The JSON summary of each run (k6 `handleSummary`) is written to `load-tests/results/`, which is ignored
by git. The published numbers, with the machine, the scenario parameters and how they were obtained, go in
`docs/load-tests.md`.

**Alternatives considered and rejected:**

- **k6 installed on the host.** It would add a tool to install and keep at a known version on every machine, and the
  scripts would have to hard-code the APIs' launch-profile ports (`5211` Ledger, `5272` Authorization) or have them
  passed by hand. The container pins the version and gets the URLs from service discovery.
- **A standalone `docker run`.** The same image, but outside Aspire: the URLs and the network would have to be passed by
  hand, the run would not show up in the dashboard next to the services' traces and metrics, and nothing would wait for
  the APIs to be ready.
- **NBomber.** A .NET load testing library, so the scripts would be C#, but it adds a project and its packages to the
  solution for code that is not part of the platform, and running it from the AppHost would mean building and starting
  that project instead of pulling a pinned image. k6 scripts stay outside the solution and can be read and run on
  their own.
- **A smoke load test in CI.** Even a short run would give numbers that cannot be compared (above), and a threshold
  tuned for the runners would either fail at random or be too loose to catch anything. The correctness it would check
  is already covered by the integration tests.

## Consequences

- Load tests are started from the Aspire dashboard against the platform as it runs locally, with no tool to install
  and no URL to configure.
- The AppHost gains one explicit-start container resource per scenario; none of them runs unless started.
- The load generator shares the machine with the services, PostgreSQL and Kafka, so it takes CPU from what it
  measures; the published numbers are for that machine and setup, not a capacity of the platform elsewhere.
- Numbers are only comparable between runs on the same machine; there is no regression check in CI, so a performance
  regression is caught only by running the scenarios again.
- The data is created by the APIs, which makes `setup` slower than a bulk load but keeps every invariant; the pool must
  be resized with the rate, or the fraud rules start blocking cards.
- The hot accounts (`holds`, merchants, the settlement account in `setup`) make `409` `concurrency_conflict` part of
  the results: the scenarios count it apart from other errors, and `setup` must retry it to fund every card.
- The default fraud limits stay in place, so the scenarios do not exercise the decline path of blocked cards.
- The run summaries in `load-tests/results/` are not versioned; only what is published in `docs/load-tests.md` is kept.
