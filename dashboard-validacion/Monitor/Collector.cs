using System.Diagnostics;
using Microsoft.Data.Sqlite;

sealed class Collector(MonitorOptions options, Session session) : BackgroundService
{
    protected override Task ExecuteAsync(CancellationToken stoppingToken) => Task.WhenAll(
        ReadEdge(new EdgeReader(options.Database), stoppingToken),
        ReadLog(new EdgeLog(options.Log), stoppingToken), ReadMeasurements(stoppingToken));

    private async Task ReadMeasurements(CancellationToken stop)
    {
        if (options.Simulator is null && options.Orders is null && options.Network is null) return;
        var simulator = new MeasurementLog(options.Simulator, "latency-*.jsonl");
        var orders = new MeasurementLog(options.Orders);
        var network = new MeasurementLog(options.Network);
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(2));
        do
        {
            session.Measurements(simulator.Read(), orders.Read(), network.Read());
        } while (await timer.WaitForNextTickAsync(stop));
    }

    private async Task ReadEdge(EdgeReader reader, CancellationToken stop)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(2));
        do
        {
            var started = Stopwatch.GetTimestamp();
            try
            {
                var data = reader.Read(session.Started);
                session.Edge(data, Stopwatch.GetElapsedTime(started).TotalMilliseconds);
            }
            catch (Exception e) when (e is SqliteException or IOException or UnauthorizedAccessException)
            {
                session.EdgeFailure(e is SqliteException sqlite
                    ? $"Interrupción de SQLite (código {sqlite.SqliteErrorCode})."
                    : e is FileNotFoundException ? "SQLite de Edge ausente." : "SQLite de Edge no accesible.",
                    Stopwatch.GetElapsedTime(started).TotalMilliseconds);
            }
        } while (await timer.WaitForNextTickAsync(stop));
    }

    private async Task ReadLog(EdgeLog reader, CancellationToken stop)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        do
        {
            var started = Stopwatch.GetTimestamp();
            try
            {
                var data = reader.Read(session.Started);
                session.Log(data, Stopwatch.GetElapsedTime(started).TotalMilliseconds);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                session.LogFailure(e is FileNotFoundException ? "Registro de Edge ausente." : "Registro de Edge no accesible.",
                    Stopwatch.GetElapsedTime(started).TotalMilliseconds);
            }
            session.FinishDueRun(Clock.Now());
        } while (await timer.WaitForNextTickAsync(stop));
    }
}
