using Edge.Api.Configuration;
using Edge.Api.Storage;
using Microsoft.Data.Sqlite;

namespace Edge.Api.Services;

internal sealed class ProcessingWorker(
    SqliteTelemetryStore store, EdgeSettings settings, TimeProvider clock,
    ILogger<ProcessingWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var count = await store.ProcessAsync(stoppingToken);
                if (count > 0)
                {
                    logger.LogDebug("Se procesaron {SampleCount} muestras en las ventanas locales.", count);
                }
                if (count == SqliteTelemetryStore.ProcessingBatchSize)
                {
                    await Task.Yield();
                    continue;
                }
            }
            catch (SqliteException error)
            {
                logger.LogWarning("SQLite rechazo el procesamiento local. Codigo {SqliteCode}.", error.SqliteErrorCode);
            }

            await Task.Delay(settings.Processing.PollInterval, clock, stoppingToken);
        }
    }
}
