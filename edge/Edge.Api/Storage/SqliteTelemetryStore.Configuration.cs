using System.Collections.Concurrent;
using Edge.Api.Models;
using Microsoft.Data.Sqlite;

namespace Edge.Api.Storage;

public sealed partial class SqliteTelemetryStore
{
    private readonly ConcurrentDictionary<string, NodeConfiguration> liveConfigurations = new(StringComparer.Ordinal);

    private static void InitializeConfigurations(SqliteCommand command)
    {
        command.CommandText = """
            CREATE TABLE IF NOT EXISTS node_configurations (
                node_id TEXT PRIMARY KEY NOT NULL,
                version INTEGER NOT NULL CHECK (version BETWEEN 0 AND 9007199254740991),
                interval_ms INTEGER NOT NULL CHECK (interval_ms BETWEEN 1000 AND 60000)
            );
            """;
        command.ExecuteNonQuery();
    }

    internal (NodeConfiguration? Configuration, bool Cached) ReadConfiguration(string nodeId)
    {
        using var connection = new SqliteConnection(connectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        var configuration = ReadConfiguration(command, nodeId);
        return (configuration, !liveConfigurations.TryGetValue(nodeId, out var live) || live != configuration);
    }

    internal async Task<string?> SaveConfigurationAsync(NodeConfiguration configuration, CancellationToken cancellationToken)
    {
        var error = await WriteAsync(command =>
        {
            command.CommandText = """
                INSERT INTO node_configurations (node_id, version, interval_ms) VALUES ($node, $version, $interval)
                ON CONFLICT (node_id) DO UPDATE SET version = excluded.version, interval_ms = excluded.interval_ms
                WHERE excluded.version > node_configurations.version;
                """;
            command.Parameters.AddWithValue("$node", configuration.NodeId);
            command.Parameters.AddWithValue("$version", configuration.Version);
            command.Parameters.AddWithValue("$interval", configuration.IntervalMs);
            if (command.ExecuteNonQuery() == 1)
            {
                return null;
            }

            var stored = ReadConfiguration(command, configuration.NodeId)!;
            if (configuration.Version < stored.Version)
            {
                return "older_version";
            }
            return configuration.IntervalMs == stored.IntervalMs ? null : "version_conflict";
        }, cancellationToken);

        if (error is null)
        {
            liveConfigurations[configuration.NodeId] = configuration;
        }
        return error;
    }

    internal void MarkConfigurationStale(string nodeId) => liveConfigurations.TryRemove(nodeId, out _);

    private static NodeConfiguration? ReadConfiguration(SqliteCommand command, string nodeId)
    {
        command.Parameters.Clear();
        command.CommandText = "SELECT version, interval_ms FROM node_configurations WHERE node_id = $node;";
        command.Parameters.AddWithValue("$node", nodeId);
        using var row = command.ExecuteReader();
        return row.Read() ? new NodeConfiguration(nodeId, row.GetInt64(0), row.GetInt32(1)) : null;
    }
}
