using Edge.Api.Services;
using Microsoft.Data.Sqlite;

namespace Edge.Api.Storage;

public sealed partial class SqliteTelemetryStore
{
    private static void InitializeProcessing(SqliteCommand command)
    {
        command.CommandText = "SELECT COUNT(*) FROM pragma_table_info('telemetry_messages') WHERE name = 'processed';";
        if ((long)command.ExecuteScalar()! == 0)
        {
            command.CommandText = """
                ALTER TABLE telemetry_messages ADD COLUMN processed INTEGER NOT NULL DEFAULT 0
                    CHECK (processed IN (0, 1));
                """;
            command.ExecuteNonQuery();
        }

        command.CommandText = """
            CREATE INDEX IF NOT EXISTS telemetry_unprocessed
                ON telemetry_messages (received_at, node_id, seq) WHERE processed = 0;
            CREATE TABLE IF NOT EXISTS processing_windows (
                node_id TEXT NOT NULL,
                window_start INTEGER NOT NULL,
                window_end INTEGER NOT NULL,
                threshold_percent INTEGER NOT NULL,
                total_samples INTEGER NOT NULL,
                active_samples INTEGER NOT NULL,
                activity_ratio REAL GENERATED ALWAYS AS (1.0 * active_samples / total_samples) STORED,
                threshold_reached INTEGER GENERATED ALWAYS AS
                    (100 * active_samples >= threshold_percent * total_samples) STORED,
                PRIMARY KEY (node_id, window_start, window_end, threshold_percent)
            );
            """;
        command.ExecuteNonQuery();
    }

    internal const int ProcessingBatchSize = 100;

    internal Task<int> ProcessAsync(CancellationToken cancellationToken) => WriteAsync(command =>
    {
        command.CommandText = """
            SELECT node_id, seq, payload, received_at FROM telemetry_messages
            WHERE processed = 0 ORDER BY received_at, node_id, seq LIMIT $limit;
            """;
        command.Parameters.AddWithValue("$limit", ProcessingBatchSize);
        var samples = new List<(string Node, long Seq, long ReceivedAt, int Value)>();
        using (var reader = command.ExecuteReader())
        {
            while (reader.Read())
            {
                var message = validator.Validate(reader.GetString(2));
                samples.Add((reader.GetString(0), reader.GetInt64(1), reader.GetInt64(3), message.Content.Value));
            }
        }

        foreach (var sample in samples)
        {
            var (start, end) = WindowProcessor.GetBounds(sample.ReceivedAt, settings.Processing.WindowSeconds);
            command.Parameters.Clear();
            command.CommandText = """
                INSERT INTO processing_windows
                    (node_id, window_start, window_end, threshold_percent, total_samples, active_samples)
                VALUES ($node, $start, $end, $threshold, 1, $active)
                ON CONFLICT (node_id, window_start, window_end, threshold_percent) DO UPDATE SET
                    total_samples = total_samples + 1, active_samples = active_samples + excluded.active_samples;
                """;
            command.Parameters.AddWithValue("$node", sample.Node);
            command.Parameters.AddWithValue("$start", start);
            command.Parameters.AddWithValue("$end", end);
            command.Parameters.AddWithValue("$threshold", settings.Processing.ThresholdPercent);
            command.Parameters.AddWithValue("$active", sample.Value);
            if (command.ExecuteNonQuery() != 1)
            {
                throw new InvalidOperationException("No se pudo guardar la ventana de la muestra.");
            }

            command.Parameters.Clear();
            command.CommandText = """
                UPDATE telemetry_messages SET processed = 1 WHERE node_id = $node AND seq = $seq AND processed = 0;
                """;
            command.Parameters.AddWithValue("$node", sample.Node);
            command.Parameters.AddWithValue("$seq", sample.Seq);
            if (command.ExecuteNonQuery() != 1)
            {
                throw new InvalidOperationException("No se pudo registrar el procesamiento de la muestra.");
            }
        }

        return samples.Count;
    }, cancellationToken);
}
