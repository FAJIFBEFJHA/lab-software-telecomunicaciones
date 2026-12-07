using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Edge.Api.Configuration;
using Edge.Api.Models;
using static Edge.Api.Services.BackendResponse;

namespace Edge.Api.Services;

internal sealed class BackendConfigurationClient(
    IHttpClientFactory clients, EdgeSettings settings, NodeCredentials credentials, TimeProvider clock)
{
    public async Task<(NodeConfiguration? Configuration, string? Error)> FetchAsync(
        string nodeId, CancellationToken stoppingToken)
    {
        using var client = clients.CreateClient(BackendTelemetryClient.ClientName);
        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/v1/device/config");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credentials.GetToken(nodeId)!);
        using var timeout = new CancellationTokenSource(settings.Delivery.Timeout, clock);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken, timeout.Token);

        try
        {
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                return (null, $"http_{(int)response.StatusCode}");
            }

            using var document = await ReadJsonAsync(response.Content, deadline.Token);
            var configuration = ParseConfiguration(document, nodeId);
            return configuration is null ? (null, "invalid_configuration") : (configuration, null);
        }
        catch (OperationCanceledException) when (!stoppingToken.IsCancellationRequested)
        {
            return (null, "timeout");
        }
        catch (Exception error) when (error is HttpRequestException or IOException)
        {
            stoppingToken.ThrowIfCancellationRequested();
            return (null, "connection_error");
        }
    }

    private static NodeConfiguration? ParseConfiguration(JsonDocument? document, string nodeId)
    {
        try
        {
            if (document is not null && TryReadEnvelope(document.RootElement, nodeId, out var data) &&
                IsInteger(Property(data, "version"), out var version) && version is >= 0 and <= TelemetryValidator.MaximumSafeInteger &&
                IsInteger(Property(data, "interval_ms"), out var interval) && interval is >= 1000 and <= 60_000)
            {
                return new NodeConfiguration(nodeId, version, (int)interval);
            }
        }
        catch (InvalidOperationException)
        {
            // Escaped invalid UTF-16 can fail when reading an otherwise parseable JSON document.
        }
        return null;
    }
}
