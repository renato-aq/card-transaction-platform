# Load tests

k6 scripts that load test the platform through its public HTTP APIs ([ADR 0014](../docs/adr/0014-load-test-the-platform-with-k6-run-from-the-aspire-apphost.md)).
Each scenario is a `grafana/k6` container resource in the AppHost (pinned tag `2.4.0`), so k6 does not have to be
installed.

| Script     | Resource   | What it does                                                   |
|------------|------------|----------------------------------------------------------------|
| `smoke.js` | `k6-smoke` | 1 VU, 5 iterations: creates a card and reads it back, with checks |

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

## Adding a scenario

Write the script in this folder, export `handleSummary = summaryFor('<scenario>')` from `lib/summary.js`, and add one
line to `AppHost.cs`: `AddK6Scenario("k6-<scenario>", "<scenario>.js");`.
