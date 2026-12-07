using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Edge.Api.Storage;

namespace Edge.Tests;

internal sealed class EdgeCampaign
{
    public const string Node = "virtual-01";
    private const string Other = "virtual-02";
    private const string TelemetryRoute = "/api/v1/telemetry";
    private const string DeviceRoute = "/api/v1/device/config";
    private const string TwinRoute = "/api/v1/twin/nodes";
    private const int InputSpacingMs = 100;
    private const int ControlObservationMs = 250;
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(20);

    private readonly string apiPath;
    private readonly string outputPath;
    private readonly Stopwatch stopwatch = Stopwatch.StartNew();
    private readonly string operatorToken = NewToken();
    private readonly List<object?[]> metrics = [];
    private readonly List<object?[]> samples = [];
    private readonly List<object?[]> requests = [];
    private readonly List<object?[]> snapshots = [];
    private readonly List<object?[]> events = [];

    private EdgeCampaign(string apiPath, string outputPath)
    {
        this.apiPath = Path.GetFullPath(apiPath);
        this.outputPath = Path.GetFullPath(outputPath);
    }

    public static async Task RunAsync(string apiPath, string outputPath)
    {
        var campaign = new EdgeCampaign(apiPath, outputPath);
        Require(File.Exists(campaign.apiPath), "No se encontro Edge.Api.dll.");
        Require(!Directory.Exists(campaign.outputPath), "Use un directorio nuevo para aislar las bases de cada ejecucion.");
        Directory.CreateDirectory(campaign.outputPath);
        var load = Enumerable.Range(0, 24).Select(index =>
            Sample.Create(index % 2 == 0 ? Node : Other, index / 2 + 1, index / 2 % 2)).ToArray();
        await campaign.RunComparisonAsync("individual", "Individual", load);
        await campaign.RunComparisonAsync("batch", "Batch", load);
        await campaign.RunOutageAsync();
        await campaign.RunCrashAsync();
        await campaign.RunLostAckAsync();
        await campaign.RunControlAsync();
        campaign.WriteResults(load);
        Console.WriteLine($"Campana completa: {campaign.outputPath}");
    }

    private async Task RunComparisonAsync(string name, string mode, Sample[] load)
    {
        using var run = NewScenario(name, mode, twoNodes: true);
        await using var backend = await SimulatedTelemetryBackend.StartAsync(run.Receiver.ReplyAsync);
        await using var edge = await StartEdgeAsync(run, backend.Url);
        var start = Elapsed();
        for (var index = 0; index < load.Length; index++)
        {
            var remaining = start + index * InputSpacingMs - Elapsed();
            if (remaining > 0)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(remaining));
            }
            await SendAsync(run, load[index]);
        }
        await WaitForDeliveryAsync(run);
        RecordFinal(run);
        Require(run.Receiver.Requests.Sum(request => request.Entries) == load.Length, "La comparacion tuvo reintentos.");
        if (mode == "Batch")
        {
            Require(run.Receiver.Requests.Any(request => request.Entries > 1), "La carga no formo lotes multiples.");
        }
    }

    private async Task RunOutageAsync()
    {
        using var run = NewScenario("outage", "Individual");
        var port = CampaignEdgeProcess.FreePort();
        string origin;
        await using (var backend = await SimulatedTelemetryBackend.StartAsync(run.Receiver.ReplyAsync, port))
        {
            origin = backend.Url;
        }
        Event(run, "backend_stopped");
        await using var edge = await StartEdgeAsync(run, origin);
        var position = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() % 10_000;
        if (position > 8000)
        {
            await Task.Delay(TimeSpan.FromMilliseconds(10_050 - position));
        }
        int[] values = [0, 1, 1, 0];
        for (var index = 0; index < values.Length; index++)
        {
            await SendAsync(run, Sample.Create(Node, index + 1, values[index]));
        }
        await WaitAsync(() =>
        {
            var rows = ReadQueue(run).Values.ToArray();
            return Task.FromResult(rows.Length == values.Length &&
                rows.All(row => row.Processed && row.Status is "Pending" or "Sending") &&
                rows.Any(row => row.LastError == "connection_error"));
        }, "procesamiento sin conexion");
        RecordSnapshot(run, "offline");
        using (var connection = CampaignEdgeProcess.OpenDatabase(run.Database))
        {
            using var command = connection.CreateCommand();
            command.CommandText = """
                SELECT COUNT(*) FROM processing_windows WHERE total_samples = 4 AND active_samples = 2
                    AND activity_ratio = 0.5 AND threshold_reached = 0;
                """;
            Require((long)command.ExecuteScalar()! == 1, "Estadisticas incorrectas durante el corte.");
        }
        using (var windows = new StreamWriter(Path.Combine(outputPath, "outage-windows.csv")))
        {
            WindowReport.Print(run.Database, windows);
        }
        await using var restoredBackend = await SimulatedTelemetryBackend.StartAsync(run.Receiver.ReplyAsync, port);
        Event(run, "backend_restored");
        await WaitForDeliveryAsync(run);
        RecordFinal(run, recoveryEligible: values.Length);
    }

    private async Task RunCrashAsync()
    {
        using var run = NewScenario("abrupt_restart", "Individual", fault: "hold_for_kill");
        await using var backend = await SimulatedTelemetryBackend.StartAsync(run.Receiver.ReplyAsync);
        await using (var first = await StartEdgeAsync(run, backend.Url))
        {
            await SendAsync(run, Sample.Create(Node, 1, 1));
            await run.Receiver.HoldEntered.Task.WaitAsync(Deadline);
            Require(ReadQueue(run)[(Node, 1)].Status == "Sending", "El envio no estaba en curso al interrumpir Edge.");
            RecordSnapshot(run, "before_kill");
            var exitCode = await first.KillAsync();
            Event(run, "edge_killed", $"pid={first.Id};exit_code={exitCode}");
            await run.Receiver.HoldCancelled.Task.WaitAsync(Deadline);
            Require(ReadQueue(run)[(Node, 1)].Status == "Sending", "La fila no conservo Sending tras la interrupcion.");
            RecordSnapshot(run, "after_kill");
        }
        await using var restarted = await StartEdgeAsync(run, backend.Url, generation: 2);
        Event(run, "edge_restarted", $"pid={restarted.Id}");
        await WaitForDeliveryAsync(run);
        Require(ReadQueue(run)[(Node, 1)].Attempts == 2, "El envio interrumpido no se recupero en el segundo intento.");
        RecordFinal(run, recoveryEligible: 1);
    }

    private async Task RunLostAckAsync()
    {
        using var run = NewScenario("lost_ack_batch", "Batch", fault: "drop_ack");
        await using var backend = await SimulatedTelemetryBackend.StartAsync(run.Receiver.ReplyAsync);
        await using var edge = await StartEdgeAsync(run, backend.Url);
        for (var seq = 1; seq <= 5; seq++)
        {
            await SendAsync(run, Sample.Create(Node, seq, seq % 2));
        }
        await WaitForDeliveryAsync(run);
        var observed = run.Receiver.Requests.ToArray();
        Require(observed.Length == 2 && observed[0] is { Effects: 5, Outcome: "aborted_ack" } &&
            observed[1] is { Effects: 0, Duplicates: 5, Outcome: "receipt" }, "La perdida de acuse no produjo el reintento esperado.");
        RecordFinal(run, recoveryEligible: 5);
    }

    private async Task RunControlAsync()
    {
        using var run = NewScenario("control", "Individual", control: true);
        await using var backend = await SimulatedTelemetryBackend.StartAsync(run.Receiver.ReplyAsync);
        await using var edge = await StartEdgeAsync(run, backend.Url);
        using var operatorClient = Client(new Uri(backend.Url));
        var initial = await WaitForConfigurationAsync(run, 0, 5000);
        await SendAsync(run, Sample.Create(Node, 1, 0, initial.Version, initial.Interval));
        await WaitForDeliveryAsync(run);
        Require(await ReadTwinAsync(operatorClient) == (0, 5000, 0, 5000), "Estado inicial simulado incorrecto.");

        using (var response = await RequestAsync(operatorClient, HttpMethod.Put, $"{TwinRoute}/{Node}/config",
            operatorToken, """{"interval_ms":1500}"""))
        {
            response.EnsureSuccessStatusCode();
        }
        events.Add([run.Name, run.Receiver.OrderAcceptedAt, "order_accepted", "version=1;interval_ms=1500"]);
        Require(await ReadTwinAsync(operatorClient) == (1, 1500, 0, 5000), "No se observo el estado pendiente simulado.");
        Event(run, "simulated_pending_observed");

        var updated = await WaitForConfigurationAsync(run, 1, 1500);
        var producerAt = Elapsed();
        Event(run, "producer_applied", "version=1;interval_ms=1500");
        await Task.Delay(updated.Interval);
        await SendAsync(run, Sample.Create(Node, 2, 1, updated.Version, updated.Interval));
        await WaitAsync(async () => await ReadTwinAsync(operatorClient) == (1, 1500, 1, 1500), "reporte simulado", ControlObservationMs);
        var observationAt = Elapsed();
        Event(run, "simulated_report_observed", "version=1;interval_ms=1500");
        var firstPoll = run.Receiver.Requests.First(request => request.Outcome == "version_1");
        Event(run, "order_to_backend_poll_ms", Format(firstPoll.ReceivedAt - run.Receiver.OrderAcceptedAt));
        Event(run, "order_to_producer_ms", Format(producerAt - run.Receiver.OrderAcceptedAt));
        Event(run, "order_to_simulated_report_ms", Format(observationAt - run.Receiver.OrderAcceptedAt));
        await WaitForDeliveryAsync(run);
        RecordFinal(run);
    }

    private async Task<(long Version, int Interval)> WaitForConfigurationAsync(Scenario run, long version, int interval)
    {
        await WaitAsync(async () =>
        {
            using var response = await RequestAsync(run.Client, HttpMethod.Get, DeviceRoute, run.Tokens[Node]);
            if (response.StatusCode == HttpStatusCode.ServiceUnavailable)
            {
                return false;
            }
            response.EnsureSuccessStatusCode();
            using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            var data = document.RootElement.GetProperty("data");
            return data.GetProperty("node_id").GetString() == Node && data.GetProperty("version").GetInt64() == version &&
                data.GetProperty("interval_ms").GetInt32() == interval;
        }, $"recepcion de configuracion {version}", ControlObservationMs);
        return (version, interval);
    }

    private async Task<(long Version, int Interval, long? ReportedVersion, int? ReportedInterval)> ReadTwinAsync(HttpClient client)
    {
        using var response = await RequestAsync(client, HttpMethod.Get, TwinRoute, operatorToken);
        response.EnsureSuccessStatusCode();
        using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var node = document.RootElement.GetProperty("data")[0];
        var desired = node.GetProperty("desired");
        var reported = node.GetProperty("reported");
        return (desired.GetProperty("version").GetInt64(), desired.GetProperty("interval_ms").GetInt32(),
            reported.ValueKind == JsonValueKind.Null ? null : reported.GetProperty("version").GetInt64(),
            reported.ValueKind == JsonValueKind.Null ? null : reported.GetProperty("interval_ms").GetInt32());
    }

    private async Task SendAsync(Scenario run, Sample sample)
    {
        var sentAt = Elapsed();
        using var response = await RequestAsync(run.Client, HttpMethod.Post, TelemetryRoute, run.Tokens[sample.Node], sample.Original);
        var acceptedAt = Elapsed();
        Require(response.StatusCode == HttpStatusCode.Created, $"{run.Name}: recepcion sin HTTP 201.");
        run.Input.Add(new AcceptedSample(sample, sentAt, acceptedAt));
    }

    private static async Task<HttpResponseMessage> RequestAsync(HttpClient client, HttpMethod method,
        string route, string token, string? body = null)
    {
        using var request = new HttpRequestMessage(method, route);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (body is not null)
        {
            request.Content = new StringContent(body, Encoding.UTF8, "application/json");
        }
        return await client.SendAsync(request);
    }

    private static Task WaitForDeliveryAsync(Scenario run) => WaitAsync(() =>
    {
        var rows = ReadQueue(run);
        return Task.FromResult(rows.Count == run.Input.Count && rows.Values.All(
            row => row.Status == "Delivered" && row.Processed));
    }, $"entrega y procesamiento de {run.Name}");

    public static async Task WaitAsync(Func<Task<bool>> ready, string description, int pollMs = 25)
    {
        var timeout = Stopwatch.StartNew();
        while (!await ready())
        {
            Require(timeout.Elapsed < Deadline, $"Tiempo agotado: {description}.");
            await Task.Delay(pollMs);
        }
    }

    private static Dictionary<(string Node, long Seq), QueueRow> ReadQueue(Scenario run)
    {
        using var connection = CampaignEdgeProcess.OpenDatabase(run.Database);
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT node_id, seq, payload, status, processed, attempt_count, received_at, delivered_at, last_error
            FROM telemetry_messages;
            """;
        using var reader = command.ExecuteReader();
        var result = new Dictionary<(string Node, long Seq), QueueRow>();
        while (reader.Read())
        {
            result.Add((reader.GetString(0), reader.GetInt64(1)), new QueueRow(reader.GetString(2), reader.GetString(3),
                reader.GetBoolean(4), reader.GetInt32(5), reader.GetInt64(6), reader.IsDBNull(7) ? null : reader.GetInt64(7),
                reader.IsDBNull(8) ? null : reader.GetString(8)));
        }
        return result;
    }

    private void RecordSnapshot(Scenario run, string stage)
    {
        var rows = ReadQueue(run).Values.ToArray();
        var observed = run.Receiver.Requests.Where(request => request.Method == "POST").ToArray();
        snapshots.Add([run.Name, stage, Elapsed(), rows.Length, rows.Count(row => row.Processed),
            rows.Count(row => row.Status == "Pending"), rows.Count(row => row.Status == "Sending"),
            rows.Count(row => row.Status == "Delivered"), rows.Count(row => row.Status == "Failed"),
            rows.Sum(row => row.Attempts), rows.Count(row => row.LastError == "connection_error"),
            run.Receiver.UniqueCount, observed.Length, observed.Sum(request => request.Bytes)]);
    }

    private void RecordFinal(Scenario run, int? recoveryEligible = null)
    {
        RecordSnapshot(run, "final");
        var rows = ReadQueue(run);
        var telemetry = run.Receiver.Requests.Where(request => request.Method == "POST").ToArray();
        var configGets = run.Receiver.Requests.Count(request => request.Method == "GET");
        var effects = telemetry.Sum(request => request.Effects);
        Require(rows.Count == run.Input.Count && run.Receiver.UniqueCount == run.Input.Count &&
            effects == run.Input.Count && rows.Values.All(row => row.Status == "Delivered"),
            $"{run.Name}: cantidades de originales/efectos/entregas incoherentes.");
        var local = new List<double>();
        var receiverAck = new List<double>();
        foreach (var accepted in run.Input)
        {
            var sample = accepted.Sample;
            var row = rows[(sample.Node, sample.Seq)];
            var atReceiver = run.Receiver.Find(sample.Node, sample.Seq);
            if (atReceiver?.FirstAckAt is not { } ackAt || row.DeliveredAt is not { } edgeAck ||
                row.Original != sample.Original || atReceiver.Original != sample.Original)
            {
                throw new InvalidOperationException($"{run.Name}: falta un acuse o se altero el original {sample.Node}/{sample.Seq}.");
            }
            var acceptMs = accepted.AcceptedAt - accepted.SentAt;
            var definitiveMs = ackAt - accepted.SentAt;
            local.Add(acceptMs);
            receiverAck.Add(definitiveMs);
            samples.Add([run.Name, sample.Node, sample.Seq, Hash(sample.Original), accepted.SentAt,
                accepted.AcceptedAt, atReceiver.AppliedAt, ackAt, row.ReceivedAt, edgeAck,
                acceptMs, definitiveMs, edgeAck - row.ReceivedAt, row.Attempts]);
        }

        var hash = Hash(string.Join('\n', run.Input.Select(entry => entry.Sample.Original)));
        metrics.Add([run.Name, run.Mode, rows.Count, run.Receiver.UniqueCount,
            rows.Values.Count(row => row.Status is "Pending" or "Sending"),
            rows.Values.Count(row => row.Status == "Failed"),
            recoveryEligible, recoveryEligible is { } eligible ? 100.0 * effects / eligible : null,
            telemetry.Sum(request => request.Duplicates), effects - run.Receiver.UniqueCount,
            telemetry.Sum(request => request.Conflicts), telemetry.Length, configGets, telemetry.Sum(request => request.Bytes),
            telemetry.Max(request => request.Entries), local.Average(), local.Max(), receiverAck.Average(), receiverAck.Max(), hash]);
        foreach (var request in run.Receiver.Requests.OrderBy(request => request.ReceivedAt))
        {
            requests.Add([run.Name, request.ReceivedAt, request.Method, request.Path, request.Bytes, request.Entries,
                request.Effects, request.Duplicates, request.Conflicts, request.Outcome]);
        }
    }

    private Scenario NewScenario(string name, string mode, bool twoNodes = false, bool control = false, string fault = "")
    {
        var tokens = new Dictionary<string, string> { [Node] = NewToken() };
        if (twoNodes)
        {
            tokens.Add(Other, NewToken());
        }
        var origin = new Uri($"http://127.0.0.1:{CampaignEdgeProcess.FreePort()}");
        Console.WriteLine($"Ejecutando {name}");
        return new Scenario(name, mode, Path.Combine(outputPath, $"{name}.sqlite"), origin, Client(origin),
            new CampaignReceiver(tokens, operatorToken, Elapsed, fault), tokens, control);
    }

    private Task<CampaignEdgeProcess> StartEdgeAsync(Scenario run, string backendUrl, int generation = 1) =>
        CampaignEdgeProcess.StartAsync(apiPath, run.Database, run.Origin, backendUrl, run.Mode, run.Tokens, run.Control,
            Path.Combine(outputPath, $"{run.Name}.edge.{generation}.log"));

    private void Event(Scenario run, string name, string detail = "") => events.Add([run.Name, Elapsed(), name, detail]);
    private double Elapsed() => stopwatch.Elapsed.TotalMilliseconds;
    private static HttpClient Client(Uri origin) => new() { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(5) };
    private static string NewToken() => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
    private static string Hash(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    private void WriteResults(Sample[] load)
    {
        Csv("summary.csv", """
            scenario,mode,accepted_unique,delivered_unique,pending_final,failed_final,recovery_eligible,recovery_pct,duplicate_receipts,duplicate_effects,conflicts,received_telemetry_requests,received_config_gets,received_request_body_bytes,max_entries_per_request,local_ack_mean_ms,local_ack_max_ms,receiver_ack_mean_ms,receiver_ack_max_ms,input_sha256
            """, metrics);
        Csv("samples.csv", """
            scenario,node_id,seq,original_sha256,submitted_ms,edge_ack_ms,receiver_first_effect_ms,receiver_first_ack_ms,received_at_unix_ms,delivered_at_unix_ms,local_ack_latency_ms,receiver_ack_latency_ms,edge_confirmation_latency_ms,attempts
            """, samples);
        Csv("requests.csv", """
            scenario,received_ms,method,path,received_request_body_bytes,entries,new_effects,duplicate_receipts,conflicts,outcome
            """, requests);
        Csv("snapshots.csv", """
            scenario,stage,elapsed_ms,accepted,processed,pending,sending,delivered,failed,sample_attempts,connection_errors_in_queue,receiver_unique,receiver_telemetry_requests,receiver_telemetry_bytes
            """, snapshots);
        Csv("events.csv", "scenario,elapsed_ms,event,detail", events.OrderBy(row => (double)row[1]!));
        File.WriteAllLines(Path.Combine(outputPath, "comparison-input.jsonl"), load.Select(sample => sample.Original));
        File.WriteAllText(Path.Combine(outputPath, "conditions.json"), JsonSerializer.Serialize(new
        {
            recorded_utc = DateTimeOffset.UtcNow,
            runtime = RuntimeInformation.FrameworkDescription,
            platform = RuntimeInformation.OSDescription,
            architecture = RuntimeInformation.ProcessArchitecture.ToString(),
            transport = "HTTP/1.1 loopback",
            input_samples = load.Length, input_nodes = 2, input_spacing_ms = InputSpacingMs,
            max_batch_samples = 5, batch_wait_ms = 1000, delivery_poll_ms = 50, http_timeout_ms = 5000,
            delivery_jitter_ms = 0, processing_window_s = 10, processing_threshold_pct = 75, processing_poll_ms = 50,
            configuration_poll_ms = 2000, producer_and_observer_poll_ms = ControlObservationMs,
            condition_deadline_ms = Deadline.TotalMilliseconds,
            application_bytes = "Complete telemetry request bodies read at simulated receiver"
        }, new JsonSerializerOptions { WriteIndented = true }) + Environment.NewLine);
    }

    private void Csv(string name, string header, IEnumerable<object?[]> rows)
    {
        using var file = new StreamWriter(Path.Combine(outputPath, name));
        file.WriteLine(header);
        foreach (var row in rows)
        {
            file.WriteLine(string.Join(',', row.Select(value => value is double number ? Format(number) :
                Convert.ToString(value, CultureInfo.InvariantCulture))));
        }
    }

    private static string Format(double number) => number.ToString("F3", CultureInfo.InvariantCulture);

    private static void Require(bool condition, string message)
    {
        if (!condition) { throw new InvalidOperationException(message); }
    }

    private sealed record Scenario(string Name, string Mode, string Database, Uri Origin, HttpClient Client,
        CampaignReceiver Receiver, IReadOnlyDictionary<string, string> Tokens, bool Control) : IDisposable
    {
        public List<AcceptedSample> Input { get; } = [];
        public void Dispose() => Client.Dispose();
    }

    private sealed record AcceptedSample(Sample Sample, double SentAt, double AcceptedAt);
    private sealed record QueueRow(string Original, string Status, bool Processed, int Attempts,
        long ReceivedAt, long? DeliveredAt, string? LastError);

    private sealed record Sample(string Node, long Seq, string Original)
    {
        public static Sample Create(string node, long seq, int value, long version = 0, int interval = 5000) =>
            new(node, seq, JsonSerializer.Serialize(new
            {
                node_id = node, seq, timestamp = (object?)null, value, rssi = (object?)null,
                extensions = new { pir_simulated = true, pir_source = "virtual", config_version = version, interval_ms = interval }
            }));
    }
}
