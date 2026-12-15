using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;

sealed class EdgeReader(string path)
{
    private const int Limit = 20_000;
    private string? identity;
    private long cursor;
    private long? previous;

    public EdgeRead Read(long sessionStart)
    {
        if (!File.Exists(path)) throw new FileNotFoundException("No se encuentra SQLite de Edge.");
        var file = new FileInfo(path);
        var current = file.CreationTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path, Mode = SqliteOpenMode.ReadOnly, Cache = SqliteCacheMode.Private,
            Pooling = false, DefaultTimeout = 1
        }.ToString());
        db.Open();
        using var transaction = db.BeginTransaction(deferred: true);
        var now = Clock.Now();
        using var max = Command("SELECT COALESCE(MAX(rowid), 0) FROM telemetry_messages");
        var maximum = Convert.ToInt64(max.ExecuteScalar(), CultureInfo.InvariantCulture);
        var replaced = identity is not null && (current != identity || maximum < cursor || now < previous);
        var fromRow = replaced ? 0 : cursor;
        var fromTime = replaced || previous is null ? sessionStart : Math.Max(sessionStart, previous.Value - 15_000);
        var admissions = new List<Sample>();
        using (var select = Command("""
            SELECT rowid, node_id, seq, received_at FROM telemetry_messages
            WHERE rowid > $cursor ORDER BY rowid LIMIT $limit
            """, ("$cursor", fromRow), ("$limit", Limit)))
        using (var results = select.ExecuteReader())
        {
            while (results.Read())
            {
                fromRow = results.GetInt64(0);
                var received = results.GetInt64(3);
                if (received >= sessionStart) admissions.Add(new(results.GetString(1), results.GetInt64(2), received, null));
            }
        }
        var confirmations = new List<Sample>();
        using (var select = Command("""
            SELECT node_id, seq, received_at, delivered_at FROM telemetry_messages
            WHERE status = 'Delivered' AND delivered_at >= $start AND delivered_at <= $end LIMIT $limit
            """, ("$start", fromTime), ("$end", now), ("$limit", Limit + 1)))
        using (var results = select.ExecuteReader())
            while (results.Read()) confirmations.Add(new(results.GetString(0), results.GetInt64(1), results.GetInt64(2), results.GetInt64(3)));

        var queue = new List<QueueDepth>();
        using (var select = Command("""
            SELECT node_id, SUM(status = 'Pending'), SUM(status = 'Sending'), SUM(status = 'Failed')
            FROM telemetry_messages GROUP BY node_id
            """))
        using (var results = select.ExecuteReader())
            while (results.Read()) queue.Add(new(results.GetString(0), results.GetInt64(1), results.GetInt64(2), results.GetInt64(3)));

        var windows = new List<ProcessingWindow>();
        // El índice de las ventanas empieza por nodo. Consultar las últimas por nodo evita ordenar la tabla entera.
        using var window = Command("""
            SELECT window_start, window_end, threshold_percent, total_samples, active_samples, activity_ratio, threshold_reached
            FROM processing_windows WHERE node_id = $node
            ORDER BY window_start DESC, window_end DESC, threshold_percent DESC LIMIT 8
            """, ("$node", ""));
        foreach (var node in queue)
        {
            window.Parameters["$node"].Value = node.Node;
            using var results = window.ExecuteReader();
            while (results.Read())
                windows.Add(new(node.Node, results.GetInt64(0), results.GetInt64(1), results.GetDouble(2),
                    results.GetInt64(3), results.GetInt64(4), results.GetDouble(5), results.GetInt64(6) != 0));
        }
        transaction.Commit();
        var truncated = fromRow < maximum || confirmations.Count > Limit;
        identity = current;
        cursor = fromRow;
        if (!truncated) previous = now;
        return new(now, replaced, truncated, admissions, confirmations, queue, windows);

        SqliteCommand Command(string sql, params (string Key, object Value)[] parameters)
        {
            var result = db.CreateCommand();
            result.Transaction = transaction;
            result.CommandTimeout = 1;
            result.CommandText = sql;
            foreach (var (key, value) in parameters) result.Parameters.AddWithValue(key, value);
            return result;
        }
    }
}

sealed class EdgeLog(string? configured)
{
    private const int ChunkBytes = 256 * 1024;
    private static readonly Regex Post = new(@"^Solicitud de entrega (Individual|Batch) para ([\w.-]+): (\d+) muestras y (\d+) bytes de cuerpo HTTP\.$", RegexOptions.CultureInvariant);
    private static readonly Regex Accept = new(@"^Aceptacion de telemetria para ([\w.-]+) y secuencia (\d+): (Created|Duplicate|Conflict|CapacityExceeded)\.$", RegexOptions.CultureInvariant);
    private static readonly Regex DeliveryError = new(@"^(?:Fallo permanente para|Reintento para) ([\w.-]+), secuencia (\d+),.*?: ([\w.-]+)[.;]", RegexOptions.CultureInvariant);
    private static readonly Regex StorageError = new(@"^SQLite rechazo telemetria de ([\w.-]+) con secuencia (\d+)\.", RegexOptions.CultureInvariant);
    private string? active;
    private long fileStamp;
    private long offset;
    private byte[] partial = [];
    private bool hadMissing;

    public LogRead Read(long sessionStart)
    {
        var now = Clock.Now();
        var path = Resolve();
        if (path is null)
        {
            hadMissing = true;
            throw new FileNotFoundException("No se encuentra el registro de consola de Edge.");
        }
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var stamp = File.GetCreationTimeUtc(path).Ticks;
        var newFile = path != active || stamp != fileStamp;
        var discontinuous = active is not null && (newFile || stream.Length < offset || hadMissing);
        if (newFile || stream.Length < offset)
        {
            offset = newFile && File.GetCreationTimeUtc(path) < DateTimeOffset.FromUnixTimeMilliseconds(sessionStart).UtcDateTime
                ? stream.Length : 0;
            partial = [];
        }
        hadMissing = false;
        active = path;
        fileStamp = stamp;
        stream.Position = offset;
        var block = new byte[ChunkBytes];
        var count = stream.Read(block);
        offset = stream.Position;
        var captured = new List<LogEvent>();
        var buffer = new byte[partial.Length + count];
        partial.CopyTo(buffer, 0);
        block.AsSpan(0, count).CopyTo(buffer.AsSpan(partial.Length));
        var start = 0;
        for (var index = 0; index < buffer.Length; index++)
        {
            if (buffer[index] != '\n') continue;
            var line = Encoding.UTF8.GetString(buffer.AsSpan(start, index - start)).Trim().TrimStart('\uFEFF');
            start = index + 1;
            var entry = Parse(line, now);
            if (entry is not null && (entry.EventAt is null || entry.EventAt >= sessionStart)) captured.Add(entry);
        }
        partial = buffer[start..];
        if (partial.Length > ChunkBytes)
        {
            partial = [];
            discontinuous = true;
        }
        var delayed = offset < stream.Length;
        return new(now, discontinuous || delayed,
            delayed ? "Lectura parcial del registro. Se reanudará desde el cursor." :
                discontinuous ? "Registro rotado, truncado o vuelto a abrir." : "Seguimiento incremental del registro.",
            captured);
    }

    private string? Resolve()
    {
        if (configured is null) return null;
        if (File.Exists(configured)) return configured;
        if (!Directory.Exists(configured)) return null;
        return new DirectoryInfo(configured).EnumerateFiles("edge*")
            .Where(f => (f.Extension.Equals(".log", StringComparison.OrdinalIgnoreCase) ||
                f.Extension.Equals(".txt", StringComparison.OrdinalIgnoreCase) ||
                f.Extension.Equals(".out", StringComparison.OrdinalIgnoreCase)) &&
                !f.Name.Contains("stderr", StringComparison.OrdinalIgnoreCase) &&
                !f.Name.Contains("error", StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(f => f.CreationTimeUtc).ThenByDescending(f => f.LastWriteTimeUtc)
            .FirstOrDefault()?.FullName;
    }

    private static LogEvent? Parse(string line, long acquired)
    {
        if (line.Length is 0 or > 8192) return null;
        long? origin = null;
        if (line.StartsWith('{'))
        {
            try
            {
                using var json = JsonDocument.Parse(line);
                var row = json.RootElement;
                if (!row.TryGetProperty("Message", out var message) || message.ValueKind != JsonValueKind.String) return null;
                if (row.TryGetProperty("Timestamp", out var timestamp) && timestamp.ValueKind == JsonValueKind.String &&
                    Metrics.Date(timestamp.GetString(), out var eventTime)) origin = eventTime;
                line = message.GetString()!;
            }
            catch (JsonException) { return null; }
        }
        var post = Post.Match(line);
        if (post.Success && Number(post, 3) is { } entries && Number(post, 4) is { } bytes)
            return new("post", post.Groups[2].Value, origin, acquired, bytes, post.Groups[1].Value.ToLowerInvariant(), entries);
        var acceptance = Accept.Match(line);
        if (acceptance.Success)
            return new(acceptance.Groups[3].Value switch
            {
                "Duplicate" => "duplicate", "Conflict" => "conflict", "CapacityExceeded" => "capacity", _ => "created"
            }, acceptance.Groups[1].Value, origin, acquired, Seq: Number(acceptance, 2));
        var error = DeliveryError.Match(line);
        if (error.Success)
            return new(error.Groups[3].Value is "http_409" or "batch_http_409" ? "backendConflict" : "error",
                error.Groups[1].Value, origin, acquired, Seq: Number(error, 2));
        var storage = StorageError.Match(line);
        if (storage.Success)
            return new("storageError", storage.Groups[1].Value, origin, acquired, Seq: Number(storage, 2));
        return null;
    }

    private static long? Number(Match match, int group) =>
        long.TryParse(match.Groups[group].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var value) ? value : null;
}
