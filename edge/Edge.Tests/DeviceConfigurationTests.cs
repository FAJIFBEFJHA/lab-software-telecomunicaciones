using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Microsoft.AspNetCore.Http;

namespace Edge.Tests;

public sealed class DeviceConfigurationTests
{
    private const string Node = "virtual-01";
    private const string Other = "esp32-02";
    private const string Route = "/api/v1/device/config";
    private static string Token => EdgeTestHost.NodeToken;
    private static string OtherToken => EdgeTestHost.OtherToken;

    [Fact]
    public async Task PollsWithEachNodesBearerAndOnlyReturnsTheAuthenticatedIdentity()
    {
        await using var backend = await SimulatedTelemetryBackend.StartAsync((request, context) =>
        {
            Assert.Equal(Route, request.Path);
            Assert.True(HttpMethods.IsGet(context.Request.Method));
            Assert.Equal("", request.Body);
            return request.Authorization switch
            {
                var bearer when bearer == $"Bearer {Token}" => ReplyAsync(context, Node, 0, 1000),
                var bearer when bearer == $"Bearer {OtherToken}" => ReplyAsync(context, Other, 9_007_199_254_740_991, 60_000),
                _ => SimulatedTelemetryBackend.ReplyAsync(context, 401)
            };
        });
        await using var edge = await StartAsync(backend.Url);
        Assert.Equal(new Configuration(Node, 0, 1000, false), await WaitForAsync(edge, Token, version: 0));
        Assert.Equal(new Configuration(Other, 9_007_199_254_740_991, 60_000, false),
            await WaitForAsync(edge, OtherToken, version: 9_007_199_254_740_991));
        Assert.Equal(new Configuration(Node, 0, 1000, false),
            await GetAsync(edge, Token, $"{Route}?node_id={Other}"));
        Assert.Equal(2, edge.ReadCount("SELECT COUNT(*) FROM node_configurations;"));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("incorrect")]
    [InlineData("unknown")]
    public async Task RequiresKnownBearer(string? credential)
    {
        await using var edge = await EdgeTestHost.StartAsync();
        var token = credential == "unknown" ? new string('c', 64) : credential;
        var response = await GetAsync(edge, token, expected: HttpStatusCode.Unauthorized);
        Assert.Null(response);
    }

    [Fact]
    public async Task UpdatesToHigherVersionAndRetainsLatestAcrossRejectionsAndRestart()
    {
        var fixture = new Fixture(Body(Node, 1, 5000));
        await using var backend = await SimulatedTelemetryBackend.StartAsync(fixture.ReplyAsync);
        await using var edge = await StartAsync(backend.Url);
        await WaitForAsync(edge, Token, 1);
        fixture.Body = Body(Node, 3, 3000);
        Assert.Equal(new Configuration(Node, 3, 3000, false), await WaitForAsync(edge, Token, 3));

        fixture.Body = Body(Node, 2, 1500);
        Assert.Equal(new Configuration(Node, 3, 3000, true), await WaitForAsync(edge, Token, 3, cached: true));
        fixture.Body = Body(Node, 3, 3000);
        await WaitForAsync(edge, Token, 3);
        fixture.Body = Body(Node, 3, 4000);
        Assert.Equal(new Configuration(Node, 3, 3000, true), await WaitForAsync(edge, Token, 3, cached: true));

        await edge.RestartAsync();
        Assert.Equal(new Configuration(Node, 3, 3000, true), await GetAsync(edge, Token));
        Assert.Equal(1, edge.ReadCount("SELECT COUNT(*) FROM node_configurations WHERE version = 3 AND interval_ms = 3000;"));
    }

    [Theory]
    [InlineData("{", "broken JSON")]
    [InlineData("""{"ok":true,"data":{},"meta":{"api_version":"v1"}}""", "missing fields")]
    [InlineData("""{"ok":true,"data":{"node_id":"virtual-01","version":1,"version":2,"interval_ms":2000},"meta":{"api_version":"v1"}}""", "ambiguous version")]
    [InlineData("""{"ok":true,"data":{"node_id":"virtual-01","version":2,"interval_ms":2000},"meta":{"api_version":"v2"}}""", "wrong API")]
    [InlineData("""{"ok":true,"data":{"node_id":"esp32-02","version":2,"interval_ms":2000},"meta":{"api_version":"v1"}}""", "wrong identity")]
    [InlineData("""{"ok":true,"data":{"node_id":"\uD800","version":2,"interval_ms":2000},"meta":{"api_version":"v1"}}""", "invalid escaped identity")]
    [InlineData("""{"ok":true,"data":{"node_id":"virtual-01","version":-1,"interval_ms":2000},"meta":{"api_version":"v1"}}""", "negative version")]
    [InlineData("""{"ok":true,"data":{"node_id":"virtual-01","version":9007199254740992,"interval_ms":2000},"meta":{"api_version":"v1"}}""", "unsafe version")]
    [InlineData("""{"ok":true,"data":{"node_id":"virtual-01","version":2.1,"interval_ms":2000},"meta":{"api_version":"v1"}}""", "fractional version")]
    [InlineData("""{"ok":true,"data":{"node_id":"virtual-01","version":2,"interval_ms":"2000"},"meta":{"api_version":"v1"}}""", "string interval")]
    [InlineData("""{"ok":true,"data":{"node_id":"virtual-01","version":2,"interval_ms":999},"meta":{"api_version":"v1"}}""", "short interval")]
    [InlineData("""{"ok":true,"data":{"node_id":"virtual-01","version":2,"interval_ms":60001},"meta":{"api_version":"v1"}}""", "long interval")]
    [InlineData("""{"ok":false,"data":{"node_id":"virtual-01","version":2,"interval_ms":2000},"meta":{"api_version":"v1"}}""", "failed envelope")]
    public async Task InvalidResponseKeepsPriorConfiguration(string invalid, string reason)
    {
        var fixture = new Fixture(Body(Node, 0, 5000));
        await using var backend = await SimulatedTelemetryBackend.StartAsync(fixture.ReplyAsync);
        await using var edge = await StartAsync(backend.Url);
        await WaitForAsync(edge, Token, 0);
        fixture.Body = invalid;
        var cached = await WaitForAsync(edge, Token, 0, cached: true);
        Assert.True(cached == new Configuration(Node, 0, 5000, true), reason);
    }

    [Fact]
    public async Task DisconnectionServesOnlyPreviouslyValidatedNodesEvenAfterRestart()
    {
        var fixture = new Fixture(Body(Node, 0, 5000));
        var backend = await SimulatedTelemetryBackend.StartAsync(fixture.ReplyAsync);
        await using var edge = await StartAsync(backend.Url);
        try
        {
            await WaitForAsync(edge, Token, 0);
            await GetAsync(edge, OtherToken, expected: HttpStatusCode.ServiceUnavailable);
        }
        finally
        {
            await backend.DisposeAsync();
        }
        await WaitForAsync(edge, Token, 0, cached: true);
        await edge.RestartAsync();
        Assert.Equal(new Configuration(Node, 0, 5000, true), await GetAsync(edge, Token));
        await GetAsync(edge, OtherToken, expected: HttpStatusCode.ServiceUnavailable);
    }

    [Fact]
    public async Task SlowPollDoesNotBlockProducerRequestsOtherNodesOrTelemetryWork()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var backend = await SimulatedTelemetryBackend.StartAsync(async (request, context) =>
        {
            if (request.Path == Route && request.Authorization == $"Bearer {Token}")
            {
                entered.TrySetResult();
                await release.Task.WaitAsync(context.RequestAborted);
                await ReplyAsync(context, Node, 1, 2000);
            }
            else if (request.Path == Route)
            {
                await ReplyAsync(context, Other, 0, 5000);
            }
            else
            {
                Assert.Equal("/api/v1/telemetry", request.Path);
                Assert.Equal("""{"node_id":"virtual-01","seq":1,"timestamp":null,"value":1,"rssi":null,"extensions":{"config_version":0,"interval_ms":5000}}""", request.Body);
                await SimulatedTelemetryBackend.ConfirmAsync(request, context);
            }
        });
        await using var edge = await StartAsync(backend.Url, "--Edge:Delivery:Enabled=true",
            "--Edge:Delivery:TimeoutMilliseconds=20000");
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            await GetAsync(edge, Token, expected: HttpStatusCode.ServiceUnavailable).WaitAsync(TimeSpan.FromSeconds(3));
            await WaitForAsync(edge, OtherToken, 0);
            using var response = await edge.PostAsync(
                """{"node_id":"virtual-01","seq":1,"timestamp":null,"value":1,"rssi":null,"extensions":{"config_version":0,"interval_ms":5000}}""", Token);
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            await EdgeTestHost.WaitUntilAsync(() => edge.ReadCount("""
                SELECT COUNT(*) FROM telemetry_messages WHERE processed = 1 AND status = 'Delivered';
                """) == 1);
        }
        finally
        {
            release.TrySetResult();
        }
        Assert.Equal(new Configuration(Node, 1, 2000, false), await WaitForAsync(edge, Token, 1));
    }

    private static Task<EdgeTestHost> StartAsync(string url, params string[] args) =>
        EdgeTestHost.StartAsync(configuration: [$"--Edge:Delivery:BackendUrl={url}",
            "--Edge:Delivery:PollMilliseconds=10", "--Edge:Processing:PollMilliseconds=10",
            "--Edge:ConfigurationSync:Enabled=true", "--Edge:ConfigurationSync:PollMilliseconds=30", .. args]);

    private static async Task<Configuration> WaitForAsync(EdgeTestHost edge, string token, long version,
        bool cached = false)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (true)
        {
            var configuration = await GetAsync(edge, token, cancellationToken: deadline.Token);
            if (configuration?.Version == version && configuration.Cached == cached)
            {
                return configuration;
            }
            await Task.Delay(20, deadline.Token);
        }
    }

    private static async Task<Configuration?> GetAsync(EdgeTestHost edge, string? token, string path = Route,
        HttpStatusCode? expected = null, CancellationToken cancellationToken = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        if (token is not null)
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        }
        using var response = await edge.Client.SendAsync(request, cancellationToken);
        if (expected is { } status)
        {
            Assert.Equal(status, response.StatusCode);
        }
        if (response.StatusCode != HttpStatusCode.OK)
        {
            Assert.Contains(response.StatusCode, new[] { HttpStatusCode.Unauthorized, HttpStatusCode.ServiceUnavailable });
            return null;
        }

        Assert.True(response.Headers.CacheControl?.NoStore);
        using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellationToken));
        var data = document.RootElement.GetProperty("data");
        var meta = document.RootElement.GetProperty("meta");
        Assert.True(document.RootElement.GetProperty("ok").GetBoolean());
        Assert.Equal("v1", meta.GetProperty("api_version").GetString());
        Assert.Equal(3, data.EnumerateObject().Count());
        return new Configuration(data.GetProperty("node_id").GetString()!, data.GetProperty("version").GetInt64(),
            data.GetProperty("interval_ms").GetInt32(), meta.TryGetProperty("cached", out var cached) && cached.GetBoolean());
    }

    private static string Body(string node, long version, int interval) =>
        SimulatedTelemetryBackend.Receipt(new { node_id = node, version, interval_ms = interval });

    private static Task ReplyAsync(HttpContext context, string node, long version, int interval) =>
        SimulatedTelemetryBackend.ReplyAsync(context, 200, Body(node, version, interval));

    private sealed record Configuration(string Node, long Version, int Interval, bool Cached);

    private sealed class Fixture(string body)
    {
        private string payload = body;
        public string Body { set => Volatile.Write(ref payload, value); }

        public Task ReplyAsync(BackendRequest request, HttpContext context) =>
            request.Authorization == $"Bearer {Token}"
                ? SimulatedTelemetryBackend.ReplyAsync(context, 200, Volatile.Read(ref payload))
                : SimulatedTelemetryBackend.ReplyAsync(context, 503);
    }
}
