var builder = DistributedApplication.CreateBuilder(args);

var postgres = builder.AddPostgres("postgres")
    .WithDataVolume();

var ledgerDb = postgres.AddDatabase("ledgerdb");
var authorizationDb = postgres.AddDatabase("authorizationdb");
var fraudDb = postgres.AddDatabase("frauddb");

var kafka = builder.AddKafka("kafka")
    .WithDataVolume()
    .WithKafkaUI();

var ledgerApi = builder.AddDotnetProject("ledger-api", "../CardPlatform.Ledger.Api")
    .WithReference(ledgerDb)
    .WaitFor(ledgerDb)
    .WithReference(kafka)
    .WaitFor(kafka);

var authorizationApi = builder.AddDotnetProject("authorization-api", "../CardPlatform.Authorization.Api")
    .WithReference(authorizationDb)
    .WaitFor(authorizationDb)
    .WithReference(ledgerApi)
    .WaitFor(ledgerApi)
    .WithReference(kafka)
    .WaitFor(kafka);

builder.AddDotnetProject("fraud-worker", "../CardPlatform.Fraud.Worker")
    .WithReference(fraudDb)
    .WaitFor(fraudDb)
    .WithReference(kafka)
    .WaitFor(kafka);

// Batch job: started on demand from the Aspire dashboard.
builder.AddDotnetProject("settlement-job", "../CardPlatform.Settlement.Job")
    .WithReference(ledgerDb)
    .WaitFor(ledgerDb)
    .WithExplicitStart();

// Load tests (k6): one container per scenario, started on demand from the Aspire dashboard.
AddK6Scenario("k6-smoke", "smoke.js");

builder.Build().Run();

// Runs a load-tests/ script in a pinned grafana/k6 container against the APIs.
IResourceBuilder<ContainerResource> AddK6Scenario(string name, string script)
{
    var loadTests = Path.GetFullPath(Path.Combine(builder.AppHostDirectory, "../../load-tests"));

    // k6 does not create the folder of the summary file, and results/ is not versioned.
    Directory.CreateDirectory(Path.Combine(loadTests, "results"));

    return builder.AddContainer(name, "grafana/k6", "2.4.0")
        .WithBindMount(loadTests, "/load-tests")
        .WithArgs("run", $"/load-tests/{script}")
        .WithReference(authorizationApi)
        .WaitFor(authorizationApi)
        .WithReference(ledgerApi)
        .WaitFor(ledgerApi)
        .WithExplicitStart();
}
