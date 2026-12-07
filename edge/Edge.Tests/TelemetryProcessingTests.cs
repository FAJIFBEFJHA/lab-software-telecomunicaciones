using System.Net;
using Edge.Api.Configuration;
using Edge.Api.Services;
using Edge.Api.Storage;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;

namespace Edge.Tests;

public sealed class TelemetryProcessingTests
{
    private const long Start = 1_800_000_000_000;
    private const string Node = "virtual-01";
    private const string OtherNode = "esp32-02";

    [Theory]
    [InlineData(0, 2, 0.5, false)]
    [InlineData(1, 3, 0.75, true)]
    public async Task WindowCountsActivityAndIncludesExactThreshold(int first, int active, double ratio, bool reached)
    {
        await using var edge = await StartAsync(new EditableClock());
        await PostAsync(edge, 1, first);
        await PostAsync(edge, 2, 1);
        await PostAsync(edge, 3, 1);
        await PostAsync(edge, 4, 0);

        await WaitForProcessedAsync(edge, 4);
        Assert.Equal(new Window(Node, Start, Start + 10_000, 75, 4, active, ratio, reached),
            Assert.Single(ReadWindows(edge)));
    }

    [Fact]
    public async Task UsesEdgeReceptionTimeWithHalfOpenWindowsAndSeparateNodes()
    {
        var clock = new EditableClock();
        await using var edge = await StartAsync(clock);
        await PostAsync(edge, 1, 1);
        clock.Now = Start + 9_999;
        await PostAsync(edge, 2, 0);
        await PostAsync(edge, 2, 1, OtherNode);
        clock.Now = Start + 10_000;
        await PostAsync(edge, 3, 1);
        clock.Now = Start + 30_000;
        await PostAsync(edge, 4, 0);

        await WaitForProcessedAsync(edge, 5);
        Assert.Equal(new[]
        {
            new Window(OtherNode, Start, Start + 10_000, 75, 1, 1, 1, true),
            new Window(Node, Start, Start + 10_000, 75, 2, 1, 0.5, false),
            new Window(Node, Start + 10_000, Start + 20_000, 75, 1, 1, 1, true),
            new Window(Node, Start + 30_000, Start + 40_000, 75, 1, 0, 0, false)
        }, ReadWindows(edge));
    }

    [Fact]
    public async Task DuplicatesConflictsAndRestartsCannotCountAnOriginalTwice()
    {
        await using var edge = await StartAsync(new EditableClock());
        await PostAsync(edge, 1, 1);
        await WaitForProcessedAsync(edge, 1);
        await PostAsync(edge, 1, 1, expected: HttpStatusCode.OK);
        await PostAsync(edge, 1, 0, expected: HttpStatusCode.Conflict);
        await edge.RestartAsync();
        await PostAsync(edge, 1, 1, expected: HttpStatusCode.OK);
        await PostAsync(edge, 2, 0);
        await WaitForProcessedAsync(edge, 2);
        Assert.Equal(new Window(Node, Start, Start + 10_000, 75, 2, 1, 0.5, false),
            Assert.Single(ReadWindows(edge)));
    }

    [Fact]
    public async Task RestartWithDifferentParametersKeepsExistingStatistics()
    {
        await using var edge = await StartAsync(new EditableClock());
        await PostAsync(edge, 1, 0);
        await WaitForProcessedAsync(edge, 1);
        await edge.RestartAsync(["--Edge:Processing:WindowSeconds=5", "--Edge:Processing:ThresholdPercent=50"]);
        await PostAsync(edge, 2, 1);
        await PostAsync(edge, 3, 0);
        await WaitForProcessedAsync(edge, 3);
        Assert.Equal(new[]
        {
            new Window(Node, Start, Start + 5_000, 50, 2, 1, 0.5, true),
            new Window(Node, Start, Start + 10_000, 75, 1, 0, 0, false)
        }, ReadWindows(edge));
    }

    [Fact]
    public async Task ProcessesWhileBackendConnectionIsRefused()
    {
        var backend = await SimulatedTelemetryBackend.StartAsync((_, _) => Task.CompletedTask);
        var url = backend.Url;
        await backend.DisposeAsync();
        await using var edge = await StartAsync(new EditableClock(),
            "--Edge:Delivery:Enabled=true", $"--Edge:Delivery:BackendUrl={url}");
        await PostAsync(edge, 1, 1);
        await WaitForProcessedAsync(edge, 1);
        await EdgeTestHost.WaitUntilAsync(() => edge.ReadCount("""
            SELECT COUNT(*) FROM telemetry_messages WHERE status = 'Pending' AND attempt_count > 0;
            """) == 1);
        Assert.Equal(1, Assert.Single(ReadWindows(edge)).Active);
    }

    [Fact]
    public async Task ProcessingAndReceptionContinueWhileDeliveryIsInFlight()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var backend = await SimulatedTelemetryBackend.StartAsync(async (request, context) =>
        {
            entered.TrySetResult();
            await release.Task.WaitAsync(context.RequestAborted);
            await SimulatedTelemetryBackend.ConfirmAsync(request, context);
        });
        await using var edge = await StartAsync(new EditableClock(), "--Edge:Delivery:Enabled=true",
            $"--Edge:Delivery:BackendUrl={backend.Url}", "--Edge:Delivery:PollMilliseconds=10",
            "--Edge:Delivery:TimeoutMilliseconds=15000");
        try
        {
            await PostAsync(edge, 1, 1);
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            await Task.WhenAll(Enumerable.Range(2, 12).Select(seq => PostAsync(edge, seq, seq % 2)));
            await WaitForProcessedAsync(edge, 13);
            Assert.Equal(1, edge.ReadCount("SELECT COUNT(*) FROM telemetry_messages WHERE status = 'Sending';"));
            Assert.Equal(7, Assert.Single(ReadWindows(edge)).Active);
        }
        finally
        {
            release.TrySetResult();
        }
        await EdgeTestHost.WaitUntilAsync(() => edge.ReadCount(
            "SELECT COUNT(*) FROM telemetry_messages WHERE status = 'Delivered' AND processed = 1;") == 13);
    }

    [Fact]
    public async Task MigratesOldQueueAndRollsBackStatisticsIfMarkingFails()
    {
        var path = Path.Combine(Path.GetTempPath(), $"edge-phase3-{Guid.NewGuid():N}.sqlite");
        var clock = new EditableClock();
        var settings = new EdgeSettings(path, 100, 3,
            new DeliverySettings(false, null, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(1),
                DeliveryMode.Individual, 10, 2000, 0),
            new ProcessingSettings(10, 75, TimeSpan.FromMilliseconds(500)),
            new ConfigurationSyncSettings(false, TimeSpan.FromSeconds(2)));
        using var store = new SqliteTelemetryStore(settings, new TelemetryValidator(), clock);
        try
        {
            using var connection = new SqliteConnection($"Data Source={path};Pooling=False");
            connection.Open();
            using var command = connection.CreateCommand();
            command.CommandText = """
                CREATE TABLE telemetry_messages (
                    node_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
                    status TEXT NOT NULL, received_at INTEGER NOT NULL, attempt_count INTEGER NOT NULL,
                    next_retry_at INTEGER NOT NULL, delivered_at INTEGER NULL, last_error TEXT NULL,
                    PRIMARY KEY (node_id, seq)
                );
                INSERT INTO telemetry_messages VALUES ('virtual-01', 1, $payload, 'Delivered', $received, 1, 0, 0, NULL);
                """;
            command.Parameters.AddWithValue("$payload", EdgeTestHost.Sample);
            command.Parameters.AddWithValue("$received", Start);
            command.ExecuteNonQuery();
            store.Initialize();
            command.CommandText = """
                CREATE TRIGGER fail_mark BEFORE UPDATE OF processed ON telemetry_messages
                BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
                """;
            command.ExecuteNonQuery();
            await Assert.ThrowsAsync<SqliteException>(() => store.ProcessAsync(default));
            command.CommandText = "SELECT COUNT(*) FROM processing_windows;";
            Assert.Equal(0L, command.ExecuteScalar());
            command.CommandText = "SELECT processed FROM telemetry_messages;";
            Assert.Equal(0L, command.ExecuteScalar());

            command.CommandText = "DROP TRIGGER fail_mark;";
            command.ExecuteNonQuery();
            store.Initialize();
            Assert.Equal(1, await store.ProcessAsync(default));
            Assert.Equal(0, await store.ProcessAsync(default));
            command.CommandText = "SELECT total_samples FROM processing_windows;";
            Assert.Equal(1L, command.ExecuteScalar());
            command.CommandText = "SELECT payload FROM telemetry_messages WHERE status = 'Delivered';";
            Assert.Equal(EdgeTestHost.Sample, command.ExecuteScalar());
        }
        finally
        {
            File.Delete(path);
        }
    }

    private static Task<EdgeTestHost> StartAsync(EditableClock clock, params string[] args) =>
        EdgeTestHost.StartAsync(configuration: ["--Edge:Processing:PollMilliseconds=10", .. args],
            configureServices: services => services.AddSingleton<TimeProvider>(clock));

    private static async Task PostAsync(EdgeTestHost edge, int seq, int value, string node = Node,
        HttpStatusCode expected = HttpStatusCode.Created)
    {
        var sample = $$"""{"node_id":"{{node}}","seq":{{seq}},"timestamp":0,"value":{{value}},"rssi":null}""";
        using var response = await edge.PostAsync(sample, node == Node ? EdgeTestHost.NodeToken : EdgeTestHost.OtherToken);
        Assert.Equal(expected, response.StatusCode);
    }

    private static Task WaitForProcessedAsync(EdgeTestHost edge, int count) =>
        EdgeTestHost.WaitUntilAsync(() => edge.ReadCount(
            "SELECT COUNT(*) FROM telemetry_messages WHERE processed = 1;") == count);

    private static List<Window> ReadWindows(EdgeTestHost edge)
    {
        using var connection = edge.OpenDatabase();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT node_id, window_start, window_end, threshold_percent, total_samples,
                   active_samples, activity_ratio, threshold_reached
            FROM processing_windows ORDER BY window_start, node_id, window_end;
            """;
        using var rows = command.ExecuteReader();
        var windows = new List<Window>();
        while (rows.Read())
        {
            windows.Add(new Window(rows.GetString(0), rows.GetInt64(1), rows.GetInt64(2), rows.GetInt32(3),
                rows.GetInt32(4), rows.GetInt32(5), rows.GetDouble(6), rows.GetBoolean(7)));
        }
        return windows;
    }

    private sealed record Window(string Node, long Start, long End, int Threshold,
        int Total, int Active, double Ratio, bool Reached);

    private sealed class EditableClock : TimeProvider
    {
        private long now = Start;
        public long Now { set => Interlocked.Exchange(ref now, value); }
        public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(Interlocked.Read(ref now));
    }
}
