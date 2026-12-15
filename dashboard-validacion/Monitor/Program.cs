using System.Net;
using System.Text.Json;
using Microsoft.Extensions.FileProviders;

var options = MonitorOptions.Read();
var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions { Args = [], ContentRootPath = AppContext.BaseDirectory });
builder.WebHost.ConfigureKestrel(server =>
{
    server.Listen(IPAddress.Loopback, options.Port);
    server.AddServerHeader = false;
    server.Limits.MaxRequestBodySize = 8 * 1024;
});
builder.Services.ConfigureHttpJsonOptions(json => json.SerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase);
builder.Services.AddSingleton(options);
builder.Services.AddSingleton<Session>();
builder.Services.AddHostedService<Collector>();
var app = builder.Build();
var origin = $"http://127.0.0.1:{options.Port}";

app.Use(async (context, next) =>
{
    if (context.Connection.RemoteIpAddress is not { } remote || !IPAddress.IsLoopback(remote) ||
        context.Request.Host.Host != "127.0.0.1" || context.Request.Host.Port != options.Port)
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }
    if (!HttpMethods.IsGet(context.Request.Method) && !HttpMethods.IsHead(context.Request.Method) &&
        (context.Request.Headers.Origin != origin || context.Request.Headers["X-Lab3-Monitor"] != "local"))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }
    context.Response.Headers.CacheControl = "no-store";
    context.Response.Headers.ContentSecurityPolicy = "default-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";
    context.Response.Headers.XContentTypeOptions = "nosniff";
    await next(context);
});

var ui = new PhysicalFileProvider(Path.Combine(AppContext.BaseDirectory, "ui"));
app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = ui });
app.UseStaticFiles(new StaticFileOptions { FileProvider = ui });

app.MapGet("/api/estado", (Session session) => new { monitorLab3 = true, options.Mode, session.Id });
app.MapGet("/api/sesion", (Session session, string? node, int? seconds) => session.View(node, seconds is 60 or 300 ? seconds : null));
app.MapGet("/api/corridas", (Session session) => session.Runs());
app.MapGet("/api/exportar", (Session session) =>
    Results.File(session.Export(), "application/json; charset=utf-8", $"lab3-{session.Id}.json"));
app.MapPost("/api/eventos", (MarkInput input, Session session) => Apply(() => session.Mark(input)));
app.MapPost("/api/reiniciar-contadores", (Session session) => Apply(() => session.Mark(new("reset", "Línea base de contadores", null))));
app.MapPost("/api/corridas", (RunInput input, Session session) => Apply(() => session.StartRun(input)));
app.MapPost("/api/cerrar", (IHostApplicationLifetime lifetime) =>
{
    lifetime.StopApplication();
    return Results.Ok();
});
app.Run();

static IResult Apply(Func<object> action)
{
    try { return Results.Ok(action()); }
    catch (ArgumentException error) { return Results.BadRequest(new { error = error.Message }); }
}

sealed record MonitorOptions(int Port, string Mode, string Database, string? Log, string Output,
    string? Simulator, string? Orders, string? Network)
{
    public static MonitorOptions Read()
    {
        static string? Env(string name)
        {
            var value = Environment.GetEnvironmentVariable("LAB3_MONITOR_" + name);
            return string.IsNullOrWhiteSpace(value) ? null : value;
        }
        var mode = Env("MODE") ?? "live";
        if (mode is not ("live" or "isolated")) throw new ArgumentException("Modo de adquisición inválido.");
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var database = Path.GetFullPath(Env("DATABASE") ?? Path.Combine(local, "Lab3Integration", "edge.sqlite"));
        var output = Path.GetFullPath(Env("OUTPUT") ?? Path.Combine(local, "Lab3Monitor", "sesiones"));
        var log = Env("LOG") ?? Path.Combine(local, "Lab3Integration", "service-logs");
        if (!int.TryParse(Env("PORT") ?? "18743", out var port) || port is < 1024 or > 65535)
            throw new ArgumentException("Puerto inválido.");
        static string? Optional(string name) => Env(name) is { } path ? Path.GetFullPath(path) : null;
        return new(port, mode, database, Path.GetFullPath(log), output,
            Optional("SIMULATOR"), Optional("ORDERS"), Optional("NETWORK"));
    }
}
