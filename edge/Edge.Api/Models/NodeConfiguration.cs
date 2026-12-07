using System.Text.Json.Serialization;

namespace Edge.Api.Models;

internal sealed record NodeConfiguration(string NodeId, long Version, int IntervalMs);

internal sealed record ConfigurationMeta(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? Cached,
    string ApiVersion = "v1");

internal sealed record ConfigurationSuccess(NodeConfiguration Data, ConfigurationMeta Meta)
{
    public bool Ok => true;
}
