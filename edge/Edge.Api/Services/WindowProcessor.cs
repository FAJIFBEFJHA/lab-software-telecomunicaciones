namespace Edge.Api.Services;

internal static class WindowProcessor
{
    public static (long Start, long End) GetBounds(long receivedAt, int windowSeconds)
    {
        var duration = 1000L * windowSeconds;
        var remainder = receivedAt % duration;
        var start = receivedAt - (remainder < 0 ? remainder + duration : remainder);
        return (start, start + duration);
    }
}
