using Edge.Api.Models;
using Edge.Api.Services;
using Edge.Api.Storage;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;

namespace Edge.Api.Controllers;

[ApiController]
[Route("api/v1/device/config")]
public sealed class DeviceConfigurationController(
    NodeCredentials credentials, SqliteTelemetryStore store, ILogger<DeviceConfigurationController> logger) : ControllerBase
{
    [HttpGet]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public IActionResult Get()
    {
        if (!NodeCredentials.IsTransportAllowed(HttpContext))
        {
            return Failure(403, "https_required", "Utilice HTTPS fuera de loopback.");
        }
        var nodeId = credentials.AuthenticateRequest(Request);
        if (nodeId is null)
        {
            Response.Headers.WWWAuthenticate = "Bearer";
            return Failure(401, "unauthorized", "Token ausente o invalido.");
        }

        try
        {
            var (configuration, cached) = store.ReadConfiguration(nodeId);
            return configuration is null
                ? Failure(503, "configuration_unavailable", "Edge aun no dispone de una configuracion valida.")
                : Ok(new ConfigurationSuccess(configuration, new ConfigurationMeta(cached ? true : null)));
        }
        catch (SqliteException error)
        {
            logger.LogWarning("No se pudo consultar la configuracion de {NodeId}. Codigo SQLite {SqliteCode}.",
                nodeId, error.SqliteErrorCode);
            return Failure(503, "storage_unavailable", "Almacenamiento temporalmente no disponible.");
        }
    }

    private IActionResult Failure(int status, string code, string message) =>
        StatusCode(status, new TelemetryFailure(new ApiError(code, message, new Dictionary<string, string>())));
}
