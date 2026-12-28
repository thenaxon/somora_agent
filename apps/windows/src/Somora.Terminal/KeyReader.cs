using System.Text;

namespace Somora.Terminal;

/// <summary>One KEY_EVENT_RECORD of Windows, as far as it is used.</summary>
/// <param name="Code">The virtual key; 0 for what a terminal typed.</param>
internal readonly record struct KeyRecord(bool IsDown, int Repeat, int Code, char Letter, uint Held = 0);

/// <summary>Makes the bytes a Unix terminal sends out of Windows' key events. The console
/// already writes arrows and the like as escape sequences, one event for each sign.</summary>
internal sealed class KeyReader
{
    private const int Alt = 0x12, Space = 0x20;
    private const uint Control = 0x4 | 0x8, AltHeld = 0x1 | 0x2;

    /// <summary>Remembers half a sign: an emoji comes as two events, maybe not at once.</summary>
    private readonly Encoder encoder = new UTF8Encoding(false).GetEncoder();

    public byte[] Take(ReadOnlySpan<KeyRecord> records)
    {
        var text = new StringBuilder();
        foreach (var key in records)
        {
            if (IsTyped(key)) text.Append(key.Letter == ' ' && IsControlSpace(key) ? '\0' : key.Letter, Math.Max(1, key.Repeat));
        }
        var letters = text.ToString().AsSpan();
        var bytes = new byte[Encoding.UTF8.GetMaxByteCount(letters.Length + 1)];
        return bytes[..encoder.GetBytes(letters, bytes, flush: false)];
    }

    private static bool IsTyped(KeyRecord key)
    {
        // A sign typed as Alt and its number comes when Alt is let go.
        if (!key.IsDown) return key.Code == Alt && key.Letter != 0;
        // Shift alone has no letter; Control-Space has, and it is zero.
        return key.Letter != 0 || key.Code == 0 || IsControlSpace(key);
    }

    private static bool IsControlSpace(KeyRecord key) => key.Code == Space && (key.Held & Control) != 0 && (key.Held & AltHeld) == 0;
}
