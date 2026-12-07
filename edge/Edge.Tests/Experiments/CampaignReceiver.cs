using System.Collections.Concurrent;
using System.Text.Json;
using Edge.Api.Services;
using Microsoft.AspNetCore.Http;

namespace Edge.Tests;

internal sealed class CampaignReceiver(
    IReadOnlyDictionary<string, string> tokens, string operatorToken, Func<double> elapsed, string fault = "")
{
    private readonly TelemetryValidator validator = new();
    private readonly object gate = new();
    private readonly Dictionary<(string Node, long Seq), ReceivedSample> samples = new();
    private int telemetryRequests;
    private (long Version, int Interval) desired = (0, 5000);

    public ConcurrentQueue<ObservedRequest> Requests { get; } = new();
    public TaskCompletionSource HoldEntered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource HoldCancelled { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public double OrderAcceptedAt { get; private set; }

    public ReceivedSample? Find(string node, long seq)
    {
        lock (gate)
        {
            return samples.GetValueOrDefault((node, seq));
        }
    }

    public int UniqueCount
    {
        get { lock (gate) { return samples.Count; } }
    }

    public async Task ReplyAsync(BackendRequest request, HttpContext context)
    {
        var receivedAt = elapsed();
        if (request.Path == "/api/v1/device/config" && HttpMethods.IsGet(context.Request.Method))
        {
            var node = tokens.Keys.SingleOrDefault(node => request.Authorization == $"Bearer {tokens[node]}");
            if (node is null)
            {
                await SimulatedTelemetryBackend.ReplyAsync(context, 401);
                return;
            }
            (long Version, int Interval) configuration;
            lock (gate) { configuration = desired; }
            var body = SimulatedTelemetryBackend.Receipt(new
            {
                node_id = node, version = configuration.Version, interval_ms = configuration.Interval
            });
            Requests.Enqueue(new ObservedRequest(receivedAt, "GET", request.Path, 0, 0, 0, 0, 0,
                $"version_{configuration.Version}"));
            await SimulatedTelemetryBackend.ReplyAsync(context, 200, body);
            return;
        }
        if (request.Path.StartsWith("/api/v1/twin/nodes", StringComparison.Ordinal))
        {
            await ReplyToOperatorAsync(request, context);
            return;
        }
        if (!HttpMethods.IsPost(context.Request.Method) ||
            request.Path is not ("/api/v1/telemetry" or "/api/v1/telemetry/batch"))
        {
            await SimulatedTelemetryBackend.ReplyAsync(context, 404);
            return;
        }

        var batch = request.Path.EndsWith("/batch", StringComparison.Ordinal);
        using var payload = JsonDocument.Parse(request.Body);
        var originals = batch
            ? payload.RootElement.GetProperty("messages").EnumerateArray().Select(sample => sample.GetRawText()).ToArray()
            : [request.Body];
        var validated = originals.Select(validator.Validate).ToArray();
        var nodeId = validated[0].NodeId;
        if (validated.Any(sample => sample.NodeId != nodeId) ||
            !tokens.TryGetValue(nodeId, out var token) || request.Authorization != $"Bearer {token}")
        {
            await SimulatedTelemetryBackend.ReplyAsync(context, 403);
            return;
        }

        var count = Interlocked.Increment(ref telemetryRequests);
        var bytes = request.BodyBytes ?? System.Text.Encoding.UTF8.GetByteCount(request.Body);
        if (bytes != System.Text.Encoding.UTF8.GetByteCount(request.Body))
        {
            throw new InvalidOperationException("El cuerpo recibido no coincide con Content-Length.");
        }

        if (fault == "hold_for_kill" && count == 1)
        {
            Requests.Enqueue(new ObservedRequest(receivedAt, "POST", request.Path, bytes, originals.Length, 0, 0, 0, "held"));
            HoldEntered.TrySetResult();
            try
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, context.RequestAborted);
            }
            finally
            {
                HoldCancelled.TrySetResult();
            }
            return;
        }

        var dropAck = fault == "drop_ack" && count == 1;
        var statuses = new int[validated.Length];
        lock (gate)
        {
            for (var index = 0; index < validated.Length; index++)
            {
                var sample = validated[index];
                var key = (sample.NodeId, sample.Seq);
                if (!samples.TryGetValue(key, out var previous))
                {
                    samples.Add(key, new ReceivedSample(sample.Payload, elapsed(), dropAck ? null : elapsed()));
                    statuses[index] = 201;
                }
                else if (sample.Payload == previous.Original)
                {
                    samples[key] = previous with { FirstAckAt = previous.FirstAckAt ?? (dropAck ? null : elapsed()) };
                    statuses[index] = 200;
                }
                else
                {
                    statuses[index] = 409;
                }
            }
        }
        Requests.Enqueue(new ObservedRequest(receivedAt, "POST", request.Path, bytes, originals.Length,
            statuses.Count(status => status == 201), statuses.Count(status => status == 200),
            statuses.Count(status => status == 409), dropAck ? "aborted_ack" : "receipt"));
        if (dropAck)
        {
            context.Abort();
            return;
        }

        if (batch)
        {
            var results = validated.Select((sample, index) => new { index, seq = sample.Seq, status = statuses[index] });
            await SimulatedTelemetryBackend.ReplyAsync(context, 200,
                SimulatedTelemetryBackend.Receipt(new { node_id = nodeId, results }));
        }
        else
        {
            await SimulatedTelemetryBackend.ReplyAsync(context, statuses[0],
                SimulatedTelemetryBackend.Receipt(new { node_id = nodeId, seq = validated[0].Seq }));
        }
    }

    private async Task ReplyToOperatorAsync(BackendRequest request, HttpContext context)
    {
        if (request.Authorization != $"Bearer {operatorToken}")
        {
            await SimulatedTelemetryBackend.ReplyAsync(context, 401);
            return;
        }
        if (request.Path == $"/api/v1/twin/nodes/{EdgeCampaign.Node}/config" && HttpMethods.IsPut(context.Request.Method))
        {
            using var body = JsonDocument.Parse(request.Body);
            var interval = body.RootElement.GetProperty("interval_ms").GetInt32();
            (long Version, int Interval) configuration;
            lock (gate)
            {
                if (interval != desired.Interval)
                {
                    desired = (desired.Version + 1, interval);
                }
                configuration = desired;
                OrderAcceptedAt = elapsed();
            }
            await SimulatedTelemetryBackend.ReplyAsync(context, 200, SimulatedTelemetryBackend.Receipt(new
            {
                node_id = EdgeCampaign.Node, version = configuration.Version, interval_ms = configuration.Interval
            }));
        }
        else if (request.Path == "/api/v1/twin/nodes" && HttpMethods.IsGet(context.Request.Method))
        {
            object node;
            lock (gate)
            {
                var original = samples.Where(pair => pair.Key.Node == EdgeCampaign.Node)
                    .OrderByDescending(pair => pair.Key.Seq).Select(pair => pair.Value.Original).FirstOrDefault();
                using var report = original is null ? null : JsonDocument.Parse(original);
                object? reported = null;
                if (report?.RootElement.TryGetProperty("extensions", out var extensions) == true)
                {
                    reported = new
                    {
                        version = extensions.GetProperty("config_version").GetInt64(),
                        interval_ms = extensions.GetProperty("interval_ms").GetInt32()
                    };
                }
                node = new
                {
                    node_id = EdgeCampaign.Node,
                    desired = new { version = desired.Version, interval_ms = desired.Interval },
                    reported
                };
            }
            await SimulatedTelemetryBackend.ReplyAsync(context, 200, SimulatedTelemetryBackend.Receipt(new[] { node }));
        }
        else
        {
            await SimulatedTelemetryBackend.ReplyAsync(context, 404);
        }
    }

    public sealed record ReceivedSample(string Original, double AppliedAt, double? FirstAckAt);
    public sealed record ObservedRequest(double ReceivedAt, string Method, string Path, long Bytes, int Entries,
        int Effects, int Duplicates, int Conflicts, string Outcome);
}
