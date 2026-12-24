using CardPlatform.Fraud.Application;
using CardPlatform.Fraud.Infrastructure;

namespace CardPlatform.Fraud.Worker;

/// <summary>
/// Composition root of the Fraud Worker, shared by <c>Program</c> and the integration tests so both start the same
/// host. The Infrastructure layer brings the consumer of the authorization events, which records each decision in the
/// card's purchase history once per event id (ADR 0011) and judges each new approved purchase by the fraud rules, and
/// the outbox publisher, which sends the suspicions to <c>fraud-signals</c> (ADR 0010, ADR 0012).
/// </summary>
public static partial class FraudWorkerHost
{
    /// <summary>Creates the host builder with the service defaults and the Application and Infrastructure layers.</summary>
    public static HostApplicationBuilder CreateBuilder(string[] args)
    {
        HostApplicationBuilder builder = Host.CreateApplicationBuilder(args);

        builder.AddServiceDefaults();
        builder.AddFraudInfrastructure();
        builder.Services.AddFraudApplication();

        return builder;
    }

    /// <summary>Prepares a built host before it starts: in Development, applies the EF Core migrations.</summary>
    public static async Task InitializeAsync(IHost host, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(host);

        if (host.Services.GetRequiredService<IHostEnvironment>().IsDevelopment())
        {
            // Development only: other environments apply migrations as an explicit deployment step.
            await host.Services.ApplyFraudMigrationsAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// The <c>migrate</c> command: applies the EF Core migrations on a built host that was not started, so no hosted
    /// service runs, in any environment. It is the explicit deployment step that applies migrations outside
    /// Development. Returns the process exit code: 0 on success, 1 on failure, with the error in the log.
    /// </summary>
    public static async Task<int> MigrateAsync(IHost host, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(host);

        ILogger logger = host.Services
            .GetRequiredService<ILoggerFactory>()
            .CreateLogger(typeof(FraudWorkerHost).FullName!);

        try
        {
            await host.Services.ApplyFraudMigrationsAsync(cancellationToken).ConfigureAwait(false);
            LogMigrationsApplied(logger);
            return 0;
        }
#pragma warning disable CA1031 // Any failure must become exit code 1 with the error in the log.
        catch (Exception exception)
#pragma warning restore CA1031
        {
            LogMigrationsFailed(logger, exception);
            return 1;
        }
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "The Fraud migrations were applied.")]
    private static partial void LogMigrationsApplied(ILogger logger);

    [LoggerMessage(Level = LogLevel.Error, Message = "The Fraud migrations could not be applied.")]
    private static partial void LogMigrationsFailed(ILogger logger, Exception exception);
}
