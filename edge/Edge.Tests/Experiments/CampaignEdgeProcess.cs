using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using Microsoft.Data.Sqlite;

namespace Edge.Tests;

internal sealed class CampaignEdgeProcess : IAsyncDisposable
{
    private readonly Process process;
    private readonly string logPath;
    private readonly ConcurrentQueue<string> output = new();

    private CampaignEdgeProcess(ProcessStartInfo launch, string logPath)
    {
        this.logPath = logPath;
        process = new Process { StartInfo = launch };
        process.OutputDataReceived += (_, line) => Capture(line);
        process.ErrorDataReceived += (_, line) => Capture(line);
        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
    }

    public int Id => process.Id;

    public static async Task<CampaignEdgeProcess> StartAsync(string apiPath, string databasePath, Uri origin,
        string backendUrl, string mode, IReadOnlyDictionary<string, string> tokens, bool control, string logPath)
    {
        var launch = new ProcessStartInfo("dotnet")
        {
            WorkingDirectory = Path.GetDirectoryName(apiPath)!,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        foreach (var key in launch.Environment.Keys.ToArray())
        {
            if (key.StartsWith("Edge__", StringComparison.OrdinalIgnoreCase) ||
                key.StartsWith("Kestrel__", StringComparison.OrdinalIgnoreCase) ||
                key.StartsWith("ASPNETCORE_", StringComparison.OrdinalIgnoreCase) ||
                key.StartsWith("DOTNET_", StringComparison.OrdinalIgnoreCase))
            {
                launch.Environment.Remove(key);
            }
        }

        string[] args = [apiPath, $"--urls={origin}", $"--Edge:DatabasePath={databasePath}",
            "--Edge:Delivery:Enabled=true", $"--Edge:Delivery:BackendUrl={backendUrl}", $"--Edge:Delivery:Mode={mode}",
            "--Edge:Delivery:TimeoutMilliseconds=5000", "--Edge:Delivery:PollMilliseconds=50",
            "--Edge:Delivery:BatchSize=5", "--Edge:Delivery:BatchWaitMilliseconds=1000",
            "--Edge:Delivery:MaxJitterMilliseconds=0", "--Edge:Processing:WindowSeconds=10",
            "--Edge:Processing:ThresholdPercent=75", "--Edge:Processing:PollMilliseconds=50",
            $"--Edge:ConfigurationSync:Enabled={control}", "--Edge:ConfigurationSync:PollMilliseconds=2000"];
        foreach (var arg in args)
        {
            launch.ArgumentList.Add(arg);
        }
        foreach (var (identity, token) in tokens)
        {
            launch.Environment[$"Edge__Nodes__{identity}"] = token;
        }

        var edge = new CampaignEdgeProcess(launch, logPath);
        try
        {
            using var client = new HttpClient { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(2) };
            await EdgeCampaign.WaitAsync(async () =>
            {
                if (edge.process.HasExited)
                {
                    throw new InvalidOperationException($"Edge termino durante el arranque ({edge.process.ExitCode}). Consulte {logPath}.");
                }
                try
                {
                    using var response = await client.GetAsync("/api/v1/device/config");
                    return response.StatusCode == HttpStatusCode.Unauthorized;
                }
                catch (HttpRequestException)
                {
                    return false;
                }
            }, "arranque de Edge");
            return edge;
        }
        catch
        {
            await edge.DisposeAsync();
            throw;
        }
    }

    public async Task<int> KillAsync()
    {
        if (process.HasExited)
        {
            throw new InvalidOperationException("Edge termino antes de la interrupcion programada.");
        }
        process.Kill();
        await process.WaitForExitAsync();
        return process.ExitCode;
    }

    public async ValueTask DisposeAsync()
    {
        if (!process.HasExited)
        {
            process.Kill();
        }
        await process.WaitForExitAsync();
        process.Dispose();
        File.WriteAllLines(logPath, output);
    }

    public static int FreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    public static SqliteConnection OpenDatabase(string path)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path, Mode = SqliteOpenMode.ReadOnly, Pooling = false, DefaultTimeout = 3
        }.ToString());
        connection.Open();
        return connection;
    }

    private void Capture(DataReceivedEventArgs line)
    {
        if (line.Data is not null)
        {
            output.Enqueue(line.Data);
        }
    }
}
