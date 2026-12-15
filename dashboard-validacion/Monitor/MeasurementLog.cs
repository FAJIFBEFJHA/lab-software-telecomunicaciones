using System.Text;
using System.Text.Json;

sealed record ProducerAck(string Node, long Seq, long Attempt, long At, double DurationMs, string Result);
sealed record TwinOrder(string Node, long Version, long IntervalMs, long AckAt, long? AcceptedAt, long? PendingAt, long? ConvergedAt);
sealed record NetworkMeasure(long Start, long End, long Bytes, long Packets, string Layer);

sealed class MeasurementLog(string? path, string? pattern = null)
{
    private const int ChunkBytes = 256 * 1024;
    private readonly Dictionary<string, (long Stamp, long Offset, byte[] Pending)> cursors = new();

    public (JsonElement[] Rows, string State) Read()
    {
        if (path is null) return ([], "unconfigured");
        var rows = new List<JsonElement>();
        var partial = false;
        try
        {
            var paths = pattern is not null && Directory.Exists(path) ? Directory.GetFiles(path, pattern) :
                pattern is null && File.Exists(path) ? [path] : Array.Empty<string>();
            if (paths.Length == 0) return ([], "waiting");
            foreach (var file in paths)
            {
                using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                var stamp = File.GetCreationTimeUtc(file).Ticks;
                if (!cursors.TryGetValue(file, out var cursor) || cursor.Stamp != stamp || cursor.Offset > stream.Length)
                    cursor = (stamp, 0, []);
                if (stream.Length == cursor.Offset)
                {
                    partial |= cursor.Pending.Length > 0;
                    continue;
                }
                stream.Position = cursor.Offset;
                var block = new byte[ChunkBytes + cursor.Pending.Length];
                cursor.Pending.CopyTo(block, 0);
                var end = cursor.Pending.Length + stream.Read(block, cursor.Pending.Length, ChunkBytes);
                var start = 0;
                for (var index = 0; index < end; index++)
                {
                    if (block[index] != '\n') continue;
                    try
                    {
                        var line = Encoding.UTF8.GetString(block, start, index - start).Trim().TrimStart('\uFEFF');
                        using var parsed = JsonDocument.Parse(line);
                        if (parsed.RootElement.ValueKind == JsonValueKind.Object) rows.Add(parsed.RootElement.Clone());
                    }
                    catch (JsonException) { partial = true; }
                    start = index + 1;
                }
                var remainder = block[start..end];
                partial |= stream.Position < stream.Length || remainder.Length > 0;
                cursors[file] = (stamp, stream.Position, remainder.Length <= ChunkBytes ? remainder : []);
            }
            return (rows.ToArray(), partial ? "partial" : "ok");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return (rows.ToArray(), "unavailable");
        }
    }

    public static string? String(JsonElement row, string field) =>
        row.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    public static long? Time(JsonElement row, string field) => Metrics.Date(String(row, field), out var time) ? time : null;

    public static long? Long(JsonElement row, string field) => row.TryGetProperty(field, out var value) &&
        value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var number) && number >= 0 ? number : null;

    public static double? Number(JsonElement row, string field) => row.TryGetProperty(field, out var value) &&
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) && double.IsFinite(number) && number >= 0 ? number : null;
}
