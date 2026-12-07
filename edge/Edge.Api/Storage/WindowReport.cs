using System.Globalization;
using Microsoft.Data.Sqlite;

namespace Edge.Api.Storage;

internal static class WindowReport
{
    public static void Print(string databasePath, TextWriter output)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = databasePath,
            Mode = SqliteOpenMode.ReadOnly
        }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT node_id, window_start, window_end, threshold_percent,
                   total_samples, active_samples, activity_ratio, threshold_reached
            FROM processing_windows ORDER BY window_start, node_id, window_end, threshold_percent;
            """;
        using var reader = command.ExecuteReader();
        output.WriteLine("node_id,window_start_utc,window_end_utc,threshold_percent,total_samples,active_samples,activity_ratio,threshold_reached");
        while (reader.Read())
        {
            var start = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(1));
            var end = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(2));
            output.WriteLine(string.Create(CultureInfo.InvariantCulture,
                $"{reader.GetString(0)},{start:O},{end:O},{reader.GetInt32(3)},{reader.GetInt64(4)},{reader.GetInt64(5)},{reader.GetDouble(6)},{reader.GetInt32(7)}"));
        }
    }
}
