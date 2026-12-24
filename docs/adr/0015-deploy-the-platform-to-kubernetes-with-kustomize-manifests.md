# 15. Deploy the platform to Kubernetes with Kustomize manifests

**Status:** Accepted

## Context

The platform only runs under Aspire (ADR 0002): nothing is containerized, there is no Dockerfile, no Helm chart and
no manifest. The AppHost starts the four deployables (Ledger API, Authorization API, Fraud Worker and Settlement Job),
PostgreSQL and Kafka, and injects connection strings and service URLs. This decision fixes how the same platform is
deployed to a Kubernetes cluster before the manifests are written, so it can be seen running outside Aspire.

Three things exist only in `Development` today and stand in the way of any other environment:

- `/health` and `/alive` are mapped by `MapDefaultEndpoints` (`CardPlatform.ServiceDefaults`) only in `Development`,
  so a cluster has nothing to probe.
- The EF Core migrations are applied on startup only in `Development` (Ledger API, Authorization API and Fraud
  Worker); the code says other environments apply them "as an explicit deployment step", which does not exist yet.
- The Kafka topics are created by `KafkaTopicInitializer` only in `Development`; ADR 0010 says other environments
  provision topics outside the application.

The target is a local cluster on a developer machine, with images built locally and no registry. Production concerns
such as a remote registry, ingress, TLS, autoscaling, network policies, real secret management and high availability
of PostgreSQL and Kafka are out of scope.

## Decision

**Hand-written manifests with Kustomize.** The manifests live in `k8s/base` (every workload and its configuration, in
the `card-platform` namespace) and `k8s/overlays/local` (replica counts, the image tag, the pull policy and the
development secrets), and the whole platform is applied with `kubectl apply -k k8s/overlays/local`. Kustomize is
built into `kubectl`, so nothing else has to be installed, and every resource stays visible and reviewable as plain
YAML. The secrets (the PostgreSQL password and the connection strings) are generated only in the overlay; the base
refers to them by name.

**Aspire stays the local development path (ADR 0002).** `dotnet run --project src/CardPlatform.AppHost` remains how
the platform is developed and debugged; Kubernetes shows how the same services run outside it. The AppHost does not
gain a Kubernetes integration.

**Images from the .NET SDK, without a Dockerfile.** Each deployable's project sets its `ContainerRepository`, and a
script publishes the four images with `dotnet publish /t:PublishContainer` for the host's architecture into the local
container runtime. The tag is always `local`, decoupled from the solution version, so a version bump never leaves the
overlay pointing at an image that was not built. The images use the SDK's default base image family, running as the
non-root `app` user and listening on port 8080.

**The services run as `Production`.** The deployment exercises exactly the paths the code and the ADRs reserve for
"other environments": no migrations or topics created on startup, no development-only endpoints.

**Health endpoints behind a configuration flag.** `MapDefaultEndpoints` maps `/health` and `/alive` in any environment
when `HealthChecks:ExposeEndpoints` is `true`. The flag is off by default, so nothing changes for a service started
without it, and the manifests turn it on. The APIs use `/alive` for liveness and `/health` (which includes the
PostgreSQL check) for readiness and startup.

**Migrations by a `migrate` command in an `initContainer`.** Each service with a database (Ledger API, Authorization
API, Fraud Worker) gains a `migrate` command that builds the host, applies its migrations through the existing
Infrastructure code without starting the hosted services, and exits with a success or failure code. The migrations
stay in the Infrastructure layer; the host only dispatches the command (ADR 0004). A normal start outside
`Development` still does not migrate. In the manifests, `migrate` runs as an `initContainer` of each Deployment, with
the same image and environment as the main container, so the schema is up to date before a pod starts serving. When
several replicas start at once, the Npgsql provider's migration lock serializes them: one applies the migrations and
the others find them applied.

**Topics created by a Job, with auto-creation off in the broker (ADR 0010).** A `kafka-topics` Job, with the Kafka
image, waits for the broker and creates `authorizations`, `fraud-signals` and their dead-letter topics if they do not
exist, with the partitions and replication factor of `Messaging:Kafka:Topics`. The broker runs with
`KAFKA_AUTO_CREATE_TOPICS_ENABLE=false`, so no producer or consumer can create a topic with other settings before the
Job runs. The Job is removed some time after it finishes, so a new `kubectl apply -k` is not blocked by its immutable
template.

**Fraud Worker without a probe (ADR 0011).** The Fraud Worker has no HTTP endpoint. A fatal error of its Kafka
consumer already stops the process so the orchestrator restarts it, and Kubernetes restarts a container whose process
exits, so the Deployment has no liveness or readiness probe and no Service.

**Settlement as a suspended CronJob plus an on-demand script (ADR 0013).** The Settlement Job is a `CronJob` scheduled
daily in UTC, created suspended, with no concurrent runs, `restartPolicy: Never` and a low `backoffLimit`; it writes
the file to a persistent volume. Because a Job created from a CronJob cannot take extra arguments, a script derives a
Job from the deployed CronJob, adds `--date` to its arguments, creates it, waits for it to complete or fail, shows its
log and exits with a non-zero code if it failed. The derived Job inherits the image, namespace, secret, volume and
security context of the CronJob.

**Standalone Aspire Dashboard as the OTLP receiver.** The cluster runs the standalone Aspire Dashboard image, and every
workload gets `OTEL_EXPORTER_OTLP_ENDPOINT` pointing at it and its own `OTEL_SERVICE_NAME`, so traces, metrics and
logs are seen in the same dashboard as under Aspire. In the local overlay it runs without authentication.

**PostgreSQL and Kafka as plain StatefulSets with the official images.** PostgreSQL uses the official `postgres` image
with a persistent volume and an init script that creates `ledgerdb`, `authorizationdb` and `frauddb`. Kafka uses the
official `apache/kafka` image as a single-node KRaft broker and controller, with every KRaft setting written
explicitly and its log directory on a persistent volume. Each has a headless Service and a single replica. The image
tags are pinned.

**Alternatives considered and rejected:**

- **The Helm chart generated by `aspire publish`.** `Aspire.Hosting.Kubernetes` turns the AppHost into a Helm chart,
  and `aspire deploy` needs Helm and a registry the cluster can pull from. The chart would also carry what only makes
  sense locally (the k6 containers and their bind mounts, ADR 0014), the behaviour of `WithExplicitStart` resources
  such as the Settlement Job is not documented, volumes default to `emptyDir`, and it generates neither the migrations
  nor the topics this deployment needs as explicit steps.
- **Aspir8.** A community tool that generates manifests from the Aspire manifest, but its last release predates
  Aspire 13 and there is no confirmed support for Aspire 17.
- **A Helm chart of our own.** Templating, a values file and Helm itself buy little for a single local target: the
  overlay already covers the only variation (replicas, tag, secrets), and plain manifests are easier to read and to
  validate offline.
- **Operators (CloudNativePG, Strimzi).** They bring custom resource definitions and controllers to install first,
  which complicates the demo and the offline validation of the manifests, for high availability that is out of scope.
- **Bitnami images or charts.** The public Bitnami catalogue moved to a legacy repository that no longer receives
  patches; the official images are maintained and enough for a single-node setup.

## Consequences

- The whole platform starts on a local cluster with one `kubectl apply -k`, after building the images. Building and
  deploying it needs `kubectl`, the .NET SDK and a container runtime, since the SDK publishes the images into the
  local Docker daemon; `k8s/settle.sh` and `k8s/smoke.sh` also need `jq`, and the smoke test `curl` and `uuidgen`.
- The topology is now declared in two places, the AppHost and the manifests: a new service, setting or dependency has
  to be added to both, and nothing keeps them in sync but review.
- The images carry the fixed tag `local`, so rebuilding them does not change the Deployments: the pods must be
  restarted (`kubectl rollout restart`) to pick up a new build.
- Migrations run before the new pods start but while the old ones still serve: during a rollout the old pods run
  briefly on the new schema, so a migration must stay compatible with the code of the previous version.
- `/health` and `/alive` are exposed inside the cluster to anyone who can reach the Services; this is accepted for
  ClusterIP Services without ingress, and the flag keeps them off wherever it is not set.
- Workloads start before PostgreSQL, Kafka and the topics are ready: the migration `initContainer` fails and is
  restarted until the database answers, and the consumers and the outbox retry a missing topic until the Job creates
  it.
- A Fraud Worker consumer that hangs without the process exiting is not detected, since there is no probe; detecting
  it would need a consumer heartbeat, which is a separate change.
- PostgreSQL and Kafka have no high availability: one replica each, a replication factor of 1, and their data lives in
  a single persistent volume, so losing the node or the volume loses the data.
- The Settlement Job never runs on its own until the CronJob is resumed; a run for a given date goes through the
  script.
- The development secrets in the overlay are for local use only; a real environment needs proper secret management.
