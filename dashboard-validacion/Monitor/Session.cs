using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;

sealed class Session : IAsyncDisposable
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly object gate = new();
    private readonly MonitorOptions options;
    private readonly Dictionary<SampleKey, Sample> samples = [];
    private readonly List<LogEvent> events = [];
    private readonly List<Mark> marks = [];
    private readonly List<ScopedPoint> points = [];
    private readonly List<ScopedPoint> traffic = [];
    private readonly List<RunResult> runs = [];
    private readonly List<Observation<Sample>> sampleHistory = [];
    private readonly List<Observation<ProcessingWindow>> windowHistory = [];
    private readonly Dictionary<(string Node, long Start, long End, double Threshold), ProcessingWindow> knownWindows = [];
    private readonly List<ClosedRecovery> recoveryHistory = [];
    private readonly SortedSet<string> nodes = new(StringComparer.Ordinal);
    private readonly Channel<object> records = Channel.CreateBounded<object>(4096);
    private readonly Dictionary<(string Node, long Seq, long Attempt, long At), ProducerAck> producerAcks = [];
    private readonly Dictionary<(string Node, long AckAt), TwinOrder> twinOrders = [];
    private readonly Dictionary<(long Start, long End), NetworkMeasure> networkMeasures = [];
    private string simulatorState = "waiting", ordersState = "waiting", networkState = "waiting";
    private readonly Task journal;
    private SourceState sqlite = SourceState.Waiting("Esperando SQLite de Edge.");
    private SourceState log = SourceState.Waiting("Esperando el registro de Edge.");
    private List<ProcessingWindow> windows = [];
    private Sample[]? closedCohort;
    private bool closedCohortCovered;
    private long? sqliteCoveredFrom, logCoveredFrom;
    private long? cutStart, restored, cutoff;
    private int generation = 1;
    private long baseline;
    private bool incompleteCounters, havePosts, haveTimedPosts, haveUntimedPosts, haveAcceptance;
    private int dropped;
    private volatile string? journalError;
    private RunPlan? activeRun;
    private string? persistenceError;

    public string Id { get; } = DateTime.UtcNow.ToString("yyyyMMddTHHmmss") + "-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant();
    public long Started { get; } = Clock.Now();

    public Session(MonitorOptions options)
    {
        this.options = options;
        baseline = Started;
        Directory.CreateDirectory(options.Output);
        foreach (var path in Directory.EnumerateFiles(options.Output, "corrida-*.json"))
        {
            try
            {
                if (JsonSerializer.Deserialize<RunResult>(File.ReadAllText(path), Json) is { } result)
                    runs.Add(result);
            }
            catch (Exception e) when (e is JsonException or IOException or UnauthorizedAccessException)
            {
                persistenceError = "Hay una corrida anterior que no se pudo cargar.";
            }
        }
        journal = WriteJournal();
        Save("session", new { Id, Started, options.Mode, sqliteIntervalMs = 2000, logIntervalMs = 1000, rateWindowMs = 10000 });
    }

    public void Edge(EdgeRead data, double cost)
    {
        lock (gate)
        {
            var end = data.At;
            if (data.Replaced)
            {
                samples.Clear();
                knownWindows.Clear();
                generation++;
                windows = [];
                sqliteCoveredFrom = null;
                cutStart = restored = cutoff = null;
                closedCohort = null;
                RecordMark(new("source", "La base SQLite cambió. Se inicia otra cobertura.", null, end, "recolector"));
            }
            if (sqlite.AcquiredAt is { } prior && end - prior > 5000) sqliteCoveredFrom = null;
            if (data.Truncated) sqliteCoveredFrom = null;
            else sqliteCoveredFrom ??= end;
            var acquired = Clock.Now();
            foreach (var sample in data.Admissions) Observe(sample, acquired);
            foreach (var sample in data.Confirmations) Observe(sample, acquired);
            foreach (var row in data.Queue) nodes.Add(row.Node);
            windows = data.Windows;
            foreach (var window in windows)
            {
                var key = (window.Node, window.Start, window.End, window.Threshold);
                if (knownWindows.TryGetValue(key, out var previous) && previous == window) continue;
                knownWindows[key] = window;
                var observation = new Observation<ProcessingWindow>(generation, acquired, window);
                windowHistory.Add(observation);
                Save("window", observation);
            }
            sqlite = new(data.Truncated ? "partial" : "ok", end, acquired, cost,
                data.Truncated ? "Lectura parcial por límite de filas." : "Instantánea SQLite de solo lectura.");
            var start = end - Metrics.Window;
            var usable = sqliteCoveredFrom <= start && !data.Truncated;
            var recent = samples.Values.Where(s => Metrics.In(s.ReceivedAt, start, end) ||
                s.DeliveredAt is { } delivered && Metrics.In(delivered, start, end)).ToLookup(s => s.Node);
            var byNode = data.Queue.ToDictionary(row => row.Node, StringComparer.Ordinal);
            Add(null, data.Queue.Sum(row => row.Pending), data.Queue.Sum(row => row.Sending), data.Queue.Sum(row => row.Failed),
                recent.SelectMany(group => group));
            foreach (var node in nodes)
            {
                var depth = byNode.GetValueOrDefault(node);
                Add(node, depth?.Pending ?? 0, depth?.Sending ?? 0, depth?.Failed ?? 0, recent[node]);
            }
            Save("source", new { Source = "sqlite", sqlite });

            void Add(string? node, long pending, long sending, long failed, IEnumerable<Sample> candidates)
            {
                var admissions = 0;
                var confirmed = new List<Sample>();
                foreach (var sample in candidates)
                {
                    if (Metrics.In(sample.ReceivedAt, start, end)) admissions++;
                    if (sample.DeliveredAt is { } delivered && Metrics.In(delivered, start, end)) confirmed.Add(sample);
                }
                var latency = Metrics.Latencies(confirmed);
                AddPoint(points, new(node, new(end, sqlite.AcquiredAt,
                    usable ? admissions / 10.0 : null, usable ? confirmed.Count / 10.0 : null, pending, sending, failed,
                    usable ? Metrics.Percentile(latency, .5) : null, usable ? Metrics.Percentile(latency, .95) : null,
                    usable ? latency.Length : null)), "sqlitePoint");
            }
        }
    }

    public void EdgeFailure(string detail, double cost)
    {
        lock (gate)
        {
            var now = Clock.Now();
            sqliteCoveredFrom = null;
            if (sqlite.State != "unavailable") RecordMark(new("source", "Lectura SQLite interrumpida.", null, now, "recolector"));
            sqlite = new("unavailable", now, sqlite.AcquiredAt, cost, detail);
            foreach (var node in Scopes()) AddPoint(points, new(node, new(now, null)), "sqlitePoint");
            Save("source", new { Source = "sqlite", sqlite });
        }
    }

    public void Log(LogRead data, double cost)
    {
        lock (gate)
        {
            if (data.Discontinuous || log.AcquiredAt is { } prior && data.At - prior > 3500)
            {
                logCoveredFrom = null;
                incompleteCounters = true;
                havePosts = haveTimedPosts = haveUntimedPosts = haveAcceptance = false;
            }
            if (!data.Discontinuous) logCoveredFrom ??= data.At;
            log = new(data.Discontinuous ? "partial" : "ok", data.At, Clock.Now(), cost, data.Detail);
            foreach (var entry in data.Events)
            {
                events.Add(entry);
                if (entry.Node is { } node) nodes.Add(node);
                if (entry.Kind == "post")
                {
                    havePosts = true;
                    if (entry.EventAt is null) haveUntimedPosts = true;
                    else haveTimedPosts = true;
                }
                if (entry.Kind is "created" or "duplicate" or "conflict" or "capacity") haveAcceptance = true;
                Save("logEvent", entry);
            }
            var lower = data.At - Metrics.Window;
            var usable = logCoveredFrom <= lower && haveTimedPosts && !haveUntimedPosts;
            var recent = usable ? events.Where(e => e.Kind == "post" && e.EventAt is { } stamp && Metrics.In(stamp, lower, data.At))
                .ToLookup(e => e.Node) : Enumerable.Empty<LogEvent>().ToLookup(e => e.Node);
            foreach (var node in Scopes())
            {
                var body = node is null ? recent.SelectMany(group => group).Sum(e => e.Bytes ?? 0) : recent[node].Sum(e => e.Bytes ?? 0);
                AddPoint(traffic, new(node, new(data.At, log.AcquiredAt, BodyRate: usable ? body / 10.0 : null)), "trafficPoint");
            }
            Save("source", new { Source = "log", log });
        }
    }

    public void LogFailure(string detail, double cost)
    {
        lock (gate)
        {
            var now = Clock.Now();
            logCoveredFrom = null;
            incompleteCounters = true;
            havePosts = haveTimedPosts = haveUntimedPosts = haveAcceptance = false;
            if (log.State != "unavailable") RecordMark(new("source", "Lectura del registro interrumpida.", null, now, "recolector"));
            log = new("unavailable", now, log.AcquiredAt, cost, detail);
            foreach (var node in Scopes()) AddPoint(traffic, new(node, new(now, null)), "trafficPoint");
            Save("source", new { Source = "log", log });
        }
    }

    private void Observe(Sample sample, long acquired)
    {
        nodes.Add(sample.Node);
        if (samples.TryGetValue(sample.Key, out var existing) &&
            (sample.DeliveredAt is null || sample.DeliveredAt == existing.DeliveredAt)) return;
        samples[sample.Key] = sample;
        var observation = new Observation<Sample>(generation, acquired, sample);
        sampleHistory.Add(observation);
        Save("sample", observation);
    }

    private IEnumerable<string?> Scopes() => new string?[] { null }.Concat(nodes);

    public void Measurements((JsonElement[] Rows, string State) simulator, (JsonElement[] Rows, string State) orders,
        (JsonElement[] Rows, string State) network)
    {
        lock (gate)
        {
            simulatorState = simulator.State;
            ordersState = orders.State;
            networkState = network.State;
            foreach (var row in simulator.Rows)
            {
                if (MeasurementLog.String(row, "schema") != "simulator.post_latency.v1" ||
                    MeasurementLog.String(row, "node_id") is not { } node || MeasurementLog.Long(row, "seq") is not { } seq ||
                    MeasurementLog.Long(row, "attempt") is not { } attempt || MeasurementLog.Time(row, "ended_utc") is not { } at ||
                    at < Started || MeasurementLog.Number(row, "duration_ms") is not { } duration ||
                    MeasurementLog.String(row, "result") is not { } result) continue;
                var entry = new ProducerAck(node, seq, attempt, at, duration, result);
                if (producerAcks.TryAdd((node, seq, attempt, at), entry)) Save("producerAck", entry);
            }
            foreach (var row in orders.Rows)
            {
                if (MeasurementLog.String(row, "schema") != "lab3.twin_order.v1" ||
                    MeasurementLog.String(row, "node_id") is not { } node || MeasurementLog.Long(row, "version") is not { } version ||
                    MeasurementLog.Long(row, "interval_ms") is not { } interval || MeasurementLog.Time(row, "put_ack_utc") is not { } ack ||
                    ack < Started) continue;
                var entry = new TwinOrder(node, version, interval, ack, MeasurementLog.Time(row, "backend_accepted_utc"),
                    MeasurementLog.Time(row, "pending_observed_utc"), MeasurementLog.Time(row, "converged_utc"));
                if (twinOrders.TryAdd((node, ack), entry)) Save("twinOrder", entry);
            }
            foreach (var row in network.Rows)
            {
                if (MeasurementLog.String(row, "schema") != "lab3.network_window.v1" ||
                    MeasurementLog.String(row, "layer") != "ipv4" || MeasurementLog.Time(row, "start_utc") is not { } start ||
                    MeasurementLog.Time(row, "end_utc") is not { } end || end < Started || end <= start ||
                    MeasurementLog.Long(row, "bytes") is not { } bytes || MeasurementLog.Long(row, "packets") is not { } packets) continue;
                var entry = new NetworkMeasure(start, end, bytes, packets, "ipv4");
                if (networkMeasures.TryAdd((start, end), entry)) Save("networkMeasure", entry);
            }
        }
    }

    public object View(string? node, int? seconds)
    {
        lock (gate)
        {
            var now = Clock.Now();
            var from = seconds is { } duration ? now - duration * 1000L : Started;
            var sqlSeries = points.Where(row => row.Node == node && row.Point.At >= from).Select(row => row.Point).ToArray();
            var trafficSeries = traffic.Where(row => row.Node == node && row.Point.At >= from).Select(row => row.Point).ToArray();
            var acks = producerAcks.Values.Where(entry => entry.At >= from && (node is null || entry.Node == node) &&
                entry.Result is "accepted_new" or "accepted_duplicate").Select(entry => entry.DurationMs).Order().ToArray();
            return new
            {
                Id, Started, Now = now, From = from, options.Mode, Nodes = nodes.ToArray(), Sqlite = sqlite, Log = log,
                LastSqlite = points.LastOrDefault(row => row.Node == node && row.Point.AcquiredAt is not null)?.Point,
                LastTraffic = trafficSeries.LastOrDefault(), SqlSeries = sqlSeries, TrafficSeries = trafficSeries,
                Marks = marks.Where(row => row.At >= from && (row.Node is null || node is null || row.Node == node)).ToArray(),
                Windows = windows.Where(row => node is null || row.Node == node).OrderByDescending(row => row.Start).Take(12).ToArray(),
                Counters = Count(node), CountersPartial = incompleteCounters, Recovery = GetRecovery(node, now), ActiveRun = activeRun,
                JournalDropped = dropped, Warning = journalError ?? persistenceError, CounterBaseline = baseline,
                Producer = new { State = simulatorState, Count = acks.Length, P95 = Metrics.Percentile(acks, .95) },
                Orders = twinOrders.Values.Where(entry => entry.AckAt >= from && (node is null || node == entry.Node))
                    .OrderByDescending(entry => entry.AckAt).Take(12).ToArray(), OrdersState = ordersState,
                Network = node is null ? networkMeasures.Values.Where(entry => entry.End >= from).MaxBy(entry => entry.End) : null,
                NetworkState = networkState,
                TrafficClock = haveUntimedPosts ? (haveTimedPosts ? "mixed" : "read") : haveTimedPosts ? "event" : "unknown"
            };
        }
    }

    private Counters Count(string? node)
    {
        var local = events.Where(e => e.AcquiredAt >= baseline && (node is null || e.Node == node)).ToArray();
        var posts = local.Where(e => e.Kind == "post").ToArray();
        long? CountKind(string kind, bool verified)
        {
            var count = local.LongCount(e => e.Kind == kind);
            return count > 0 || verified && !incompleteCounters && log.Available ? count : null;
        }
        var postCount = CountKind("post", havePosts);
        return new(postCount, postCount is null ? null : posts.Sum(e => e.Bytes ?? 0),
            CountKind("duplicate", haveAcceptance), CountKind("conflict", haveAcceptance),
            CountKind("backendConflict", false), CountKind("error", false), CountKind("storageError", false));
    }

    private Recovery? GetRecovery(string? node, long now)
    {
        if (cutStart is not { } start) return null;
        var end = restored ?? now;
        var horizon = cutoff ?? now;
        var cohort = (closedCohort ?? samples.Values.Where(s => Metrics.In(s.ReceivedAt, start, end)).ToArray())
            .Where(s => node is null || s.Node == node).ToArray();
        var count = cohort.Count(s => s.DeliveredAt is { } delivered && delivered >= s.ReceivedAt && delivered <= horizon);
        var covered = cutoff is null ? sqliteCoveredFrom <= start : closedCohortCovered;
        var state = !covered ? "incomplete" : cutoff is not null ? "closed" : restored is not null ? "recovering" : "open";
        return new(start, restored, cutoff, cohort.Length, count, cohort.Length > 0 && covered ? 100.0 * count / cohort.Length : null, state);
    }

    public object Mark(MarkInput input)
    {
        lock (gate)
        {
            var now = Clock.Now();
            var kind = input.Kind;
            var label = input.Label?.Trim();
            if (kind is not ("note" or "cut_start" or "cut_end" or "cut_close" or "reset") ||
                string.IsNullOrEmpty(label) || label.Length > 120 || input.Node is not null && !nodes.Contains(input.Node))
                throw new ArgumentException("Selecciona un evento válido y una descripción de hasta 120 caracteres.");
            if (kind != "note" && input.Node is not null) throw new ArgumentException("Los cortes y reinicios de contadores son de sesión.");
            switch (kind)
            {
                case "cut_start" when cutStart is not null && cutoff is null:
                    throw new ArgumentException("Cierra primero la cohorte del corte anterior.");
                case "cut_start": cutStart = now; restored = cutoff = null; closedCohort = null; break;
                case "cut_end" when cutStart is null || restored is not null:
                    throw new ArgumentException("Falta un corte abierto.");
                case "cut_end": restored = now; break;
                case "cut_close" when restored is null || cutoff is not null:
                    throw new ArgumentException("Registra primero el restablecimiento.");
                case "cut_close":
                    // El punto de corte debe corresponder a una instantánea que ya se leyó.
                    if (!sqlite.Available || sqlite.AttemptedAt is not { } observed || observed < restored)
                        throw new ArgumentException("Espera una lectura de SQLite posterior al restablecimiento.");
                    cutoff = observed;
                    closedCohortCovered = sqliteCoveredFrom <= cutStart;
                    closedCohort = samples.Values.Where(s => Metrics.In(s.ReceivedAt, cutStart!.Value, restored.Value)).ToArray();
                    break;
                case "reset":
                    baseline = now;
                    incompleteCounters = !log.Available;
                    break;
            }
            var mark = new Mark(kind, label, input.Node, now);
            RecordMark(mark);
            if (kind == "cut_close")
            {
                var summary = new ClosedRecovery(mark, GetRecovery(null, now),
                    nodes.ToDictionary(node => node, node => GetRecovery(node, now), StringComparer.Ordinal));
                recoveryHistory.Add(summary);
                Save("recovery", summary);
            }
            return mark;
        }
    }

    public object StartRun(RunInput input)
    {
        lock (gate)
        {
            if (activeRun is not null) throw new ArgumentException("Ya hay una corrida en registro.");
            var label = input.Label?.Trim();
            var conditions = input.Conditions?.Trim();
            var hash = input.InputSha256?.Trim().ToLowerInvariant();
            if (string.IsNullOrEmpty(label) || label.Length > 80 || string.IsNullOrEmpty(conditions) || conditions.Length > 600 ||
                hash is null || !Regex.IsMatch(hash, "^[a-f0-9]{64}$") || input.Mode is not ("individual" or "batch") ||
                input.Seconds is < 10 or > 3600)
                throw new ArgumentException("Indica etiqueta, modo, condiciones, SHA-256 y una ventana de 10 a 3600 segundos.");
            var start = Clock.Now();
            activeRun = new(Guid.NewGuid().ToString("N"), label, input.Mode, conditions, hash, input.Seconds,
                options.Mode, start, start + input.Seconds * 1000L, Id);
            Save("runStarted", activeRun);
            RecordMark(new("run_start", "Inicio · " + label, null, start, "recolector"));
            return activeRun;
        }
    }

    public void FinishDueRun(long now)
    {
        RunResult result;
        lock (gate)
        {
            if (activeRun is not { } plan || now < plan.End + 2300) return;
            var sqliteComplete = sqliteCoveredFrom <= plan.Start && sqlite.AttemptedAt >= plan.End;
            var logComplete = logCoveredFrom <= plan.Start && log.AttemptedAt >= plan.End && haveTimedPosts && !haveUntimedPosts;
            var post = events.Where(e => e.Kind == "post" && e.EventAt is { } at && Metrics.In(at, plan.Start, plan.End)).ToArray();
            var mode = post.Length == 0 ? (bool?)null : post.All(e => e.Mode == plan.Mode);
            var cohort = samples.Values.Where(s => Metrics.In(s.ReceivedAt, plan.Start, plan.End)).ToArray();
            var confirmed = cohort.Where(s => s.DeliveredAt is { } delivered && delivered <= plan.End && delivered >= s.ReceivedAt).ToArray();
            var latency = Metrics.Latencies(confirmed);
            var notes = new List<string>();
            if (!sqliteComplete) notes.Add("Cobertura SQLite incompleta en la ventana.");
            if (!logComplete) notes.Add("POST y cuerpo HTTP sin cobertura temporal verificable.");
            if (mode == false) notes.Add("Modo observado distinto del declarado.");
            result = new(plan, logComplete ? post.LongLength : null, logComplete ? post.Sum(e => e.Bytes ?? 0) : null,
                sqliteComplete ? cohort.Length : null, sqliteComplete ? confirmed.Length : null,
                sqliteComplete ? Metrics.Percentile(latency, .5) : null, sqliteComplete ? Metrics.Percentile(latency, .95) : null,
                sqliteComplete ? latency.Length : null, mode, notes.ToArray());
            activeRun = null;
            runs.Add(result);
            RecordMark(new("run_end", "Fin · " + plan.Label, null, plan.End, "recolector"));
            Save("runFinished", result);
        }
        try
        {
            var output = Path.Combine(options.Output, "corrida-" + result.Plan.Id + ".json");
            File.WriteAllBytes(output + ".tmp", JsonSerializer.SerializeToUtf8Bytes(result, Json));
            File.Move(output + ".tmp", output);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            lock (gate) persistenceError = "No se pudo guardar la corrida en disco. Sigue disponible para exportar.";
        }
    }

    public object Runs()
    {
        lock (gate) return new { Active = activeRun, Finished = runs.OrderByDescending(r => r.Plan.Start).ToArray() };
    }

    public byte[] Export()
    {
        object snapshot;
        lock (gate)
        {
            snapshot = new
            {
                SchemaVersion = 1, Id, Started, Mode = options.Mode, ExportedAt = Clock.Now(), Sqlite = sqlite, Log = log,
                Samples = samples.Values.ToArray(), LogEvents = events.ToArray(), Marks = marks.ToArray(),
                SampleObservations = sampleHistory.ToArray(), ProcessingObservations = windowHistory.ToArray(),
                ProducerAcks = producerAcks.Values.ToArray(), TwinOrders = twinOrders.Values.ToArray(),
                NetworkMeasures = networkMeasures.Values.ToArray(),
                SqlPoints = points.ToArray(), TrafficPoints = traffic.ToArray(), Windows = windows.ToArray(),
                Recovery = GetRecovery(null, Clock.Now()), RecoveryHistory = recoveryHistory.ToArray(),
                Runs = runs.Where(r => r.Plan.SessionId == Id).ToArray(),
                ActiveRun = activeRun, JournalDropped = dropped, Warning = journalError ?? persistenceError
            };
        }
        return JsonSerializer.SerializeToUtf8Bytes(snapshot, Json);
    }

    private void AddPoint(List<ScopedPoint> list, ScopedPoint point, string type)
    {
        list.Add(point);
        Save(type, point);
    }

    private void RecordMark(Mark mark)
    {
        marks.Add(mark);
        Save("mark", mark);
    }

    private void Save(string type, object value)
    {
        if (!records.Writer.TryWrite(new { Type = type, Value = value })) dropped++;
    }

    private async Task WriteJournal()
    {
        try
        {
            await using var output = new StreamWriter(Path.Combine(options.Output, Id + ".jsonl"), append: false);
            while (await records.Reader.WaitToReadAsync())
            {
                var count = 0;
                while (count++ < 256 && records.Reader.TryRead(out var value))
                    await output.WriteLineAsync(JsonSerializer.Serialize(value, Json));
                await output.FlushAsync();
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            journalError = "No se pudo escribir el registro de sesión. La exportación en memoria sigue disponible.";
        }
    }

    public async ValueTask DisposeAsync()
    {
        records.Writer.TryComplete();
        await journal;
    }
}
