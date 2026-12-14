using System.Globalization;

static class Clock
{
    public static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
}

sealed record SourceState(string State, long? AttemptedAt, long? AcquiredAt, double? CostMs, string Detail)
{
    public static SourceState Waiting(string detail) => new("waiting", null, null, null, detail);
    public bool Available => State == "ok";
}

readonly record struct SampleKey(string Node, long Seq);
sealed record Sample(string Node, long Seq, long ReceivedAt, long? DeliveredAt)
{
    public SampleKey Key => new(Node, Seq);
}
sealed record QueueDepth(string Node, long Pending, long Sending, long Failed);
sealed record ProcessingWindow(string Node, long Start, long End, double Threshold, long Total, long Active, double Ratio, bool Detected);
sealed record EdgeRead(long At, bool Replaced, bool Truncated,
    List<Sample> Admissions, List<Sample> Confirmations, List<QueueDepth> Queue, List<ProcessingWindow> Windows);
sealed record LogEvent(string Kind, string? Node, long? EventAt, long AcquiredAt, long? Bytes = null,
    string? Mode = null, long? Samples = null, long? Seq = null);
sealed record LogRead(long At, bool Discontinuous, string Detail, List<LogEvent> Events);
sealed record MarkInput(string? Kind, string? Label, string? Node);
sealed record Mark(string Kind, string Label, string? Node, long At, string Origin = "operador");
sealed record RunInput(string? Label, string? Mode, string? Conditions, string? InputSha256, int Seconds);
sealed record RunPlan(string Id, string Label, string Mode, string Conditions, string InputSha256, int Seconds,
    string Origin, long Start, long End, string SessionId);
sealed record RunResult(RunPlan Plan, long? Requests, long? BodyBytes, int? Accepted, int? Confirmed,
    double? DeliveryP50, double? DeliveryP95, int? DeliveryCount, bool? ModeMatches, string[] Notes);
sealed record Point(long At, long? AcquiredAt, double? ReceptionRate = null, double? DeliveryRate = null,
    long? Pending = null, long? Sending = null, long? Failed = null, double? DeliveryP50 = null,
    double? DeliveryP95 = null, int? DeliveryCount = null, double? BodyRate = null);
sealed record ScopedPoint(string? Node, Point Point);
sealed record Counters(long? Posts, long? PreparedBytes, long? Duplicates, long? Conflicts,
    long? BackendConflicts, long? Errors, long? StorageErrors);
sealed record Recovery(long Start, long? Restored, long? Cutoff, int Eligible, int Confirmed, double? Percent, string State);
sealed record Observation<T>(int DatabaseGeneration, long AcquiredAt, T Value);
sealed record ClosedRecovery(Mark Mark, Recovery? All, IReadOnlyDictionary<string, Recovery?> Nodes);

static class Metrics
{
    public const long Window = 10_000;
    public static bool In(long stamp, long start, long end) => stamp >= start && stamp < end;
    public static double? Percentile(IReadOnlyList<double> ordered, double percentile) =>
        ordered.Count == 0 ? null : ordered[(int)Math.Ceiling(ordered.Count * percentile) - 1];
    public static double[] Latencies(IEnumerable<Sample> samples) => samples
        .Where(s => s.DeliveredAt >= s.ReceivedAt)
        .Select(s => (double)(s.DeliveredAt!.Value - s.ReceivedAt)).Order().ToArray();
    public static bool Date(string? text, out long value)
    {
        value = 0;
        if (text is null || !(text.EndsWith('Z') || text.Length >= 6 &&
            text[^6] is '+' or '-' && text[^3] == ':')) return false;
        if (!DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out var utc)) return false;
        value = utc.ToUnixTimeMilliseconds();
        return true;
    }
}
