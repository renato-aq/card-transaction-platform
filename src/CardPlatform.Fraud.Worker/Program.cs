using CardPlatform.Fraud.Worker;

using IHost host = FraudWorkerHost.CreateBuilder(args).Build();

// `migrate` applies the migrations and ends, without starting the hosted services (deployment step).
if (args is ["migrate", ..])
{
    return await FraudWorkerHost.MigrateAsync(host);
}

await FraudWorkerHost.InitializeAsync(host);
await host.RunAsync();

return 0;
