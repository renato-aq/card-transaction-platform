using CardPlatform.Authorization.Infrastructure;

namespace CardPlatform.Authorization.Api;

/// <summary>
/// The <c>migrate</c> command: applies the Authorization EF Core migrations and ends, without starting the HTTP server
/// or the hosted services (outbox publisher, consumers, topic initializer). It is the explicit deployment step that
/// applies migrations outside Development, in any environment. The migrations themselves stay in the Infrastructure
/// layer (ADR 0004).
/// </summary>
public static partial class MigrateCommand
{
    /// <summary>Applies the pending migrations and returns the process exit code: 0 on success, 1 on failure.</summary>
    public static async Task<int> RunAsync(IServiceProvider services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);

        ILogger logger = services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(MigrateCommand).FullName!);

        try
        {
            await services.ApplyAuthorizationMigrationsAsync(cancellationToken).ConfigureAwait(false);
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

    [LoggerMessage(Level = LogLevel.Information, Message = "The Authorization migrations were applied.")]
    private static partial void LogMigrationsApplied(ILogger logger);

    [LoggerMessage(Level = LogLevel.Error, Message = "The Authorization migrations could not be applied.")]
    private static partial void LogMigrationsFailed(ILogger logger, Exception exception);
}
