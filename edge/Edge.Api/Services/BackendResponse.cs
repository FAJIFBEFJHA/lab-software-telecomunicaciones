using System.Text;
using System.Text.Json;

namespace Edge.Api.Services;

internal static class BackendResponse
{
    private const int MaximumBytes = 64 * 1024;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    public static async Task<JsonDocument?> ReadJsonAsync(HttpContent content, CancellationToken cancellationToken)
    {
        if (content.Headers.ContentLength > MaximumBytes)
        {
            return null;
        }

        var buffer = new byte[MaximumBytes + 1];
        using var stream = await content.ReadAsStreamAsync(cancellationToken);
        var length = await stream.ReadAtLeastAsync(buffer, buffer.Length, false, cancellationToken);
        if (length > MaximumBytes)
        {
            return null;
        }

        try
        {
            _ = StrictUtf8.GetCharCount(buffer, 0, length);
            return JsonDocument.Parse(buffer.AsMemory(0, length));
        }
        catch (Exception error) when (error is JsonException or DecoderFallbackException)
        {
            return null;
        }
    }

    public static bool TryReadEnvelope(JsonElement root, string nodeId, out JsonElement data)
    {
        data = Property(root, "data");
        return Property(root, "ok").ValueKind == JsonValueKind.True &&
            IsString(Property(Property(root, "meta"), "api_version"), "v1") &&
            IsString(Property(data, "node_id"), nodeId);
    }

    public static bool IsInteger(JsonElement field, out long value)
    {
        value = 0;
        return field.ValueKind == JsonValueKind.Number && field.TryGetInt64(out value);
    }

    public static JsonElement Property(JsonElement element, string name)
    {
        JsonElement result = default;
        if (element.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in element.EnumerateObject())
            {
                if (property.NameEquals(name))
                {
                    if (result.ValueKind != JsonValueKind.Undefined)
                    {
                        return default;
                    }
                    result = property.Value;
                }
            }
        }
        return result;
    }

    private static bool IsString(JsonElement field, string expected) =>
        field.ValueKind == JsonValueKind.String && field.ValueEquals(expected);
}
