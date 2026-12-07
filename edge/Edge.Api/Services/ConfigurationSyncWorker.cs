using Edge.Api.Configuration;
using Edge.Api.Storage;
using Microsoft.Data.Sqlite;

namespace Edge.Api.Services;

internal sealed class ConfigurationSyncWorker(
    NodeCredentials credentials, BackendConfigurationClient backend, SqliteTelemetryStore store,
    EdgeSettings settings, TimeProvider clock, ILogger<ConfigurationSyncWorker> logger) : BackgroundService
{
    protected override Task ExecuteAsync(CancellationToken stoppingToken) => settings.ConfigurationSync.Enabled
        ? Task.WhenAll(credentials.NodeIds.Select(nodeId => PollAsync(nodeId, stoppingToken)))
        : Task.CompletedTask;

    private async Task PollAsync(string nodeId, CancellationToken stoppingToken)
    {
        string? previousError = null;
        while (!stoppingToken.IsCancellationRequested)
        {
            string? error;
            try
            {
                var (configuration, fetchError) = await backend.FetchAsync(nodeId, stoppingToken);
                error = configuration is null
                    ? fetchError
                    : await store.SaveConfigurationAsync(configuration, stoppingToken);
            }
            catch (SqliteException failure)
            {
                error = $"sqlite_{failure.SqliteErrorCode}";
            }

            if (error is not null)
            {
                store.MarkConfigurationStale(nodeId);
                if (error != previousError)
                {
                    logger.LogWarning("Configuracion de {NodeId} no actualizada: {Reason}.", nodeId, error);
                }
            }
            previousError = error;
            await Task.Delay(settings.ConfigurationSync.PollInterval, clock, stoppingToken);
        }
    }
}
