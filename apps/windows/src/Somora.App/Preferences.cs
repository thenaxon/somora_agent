using System.Text.Json;
using Somora.Core;

namespace Somora.App;

/// <summary>What the app remembers between starts. The key is in a file of its own
/// (<see cref="KeyStore"/>).</summary>
internal sealed class Preferences(string path)
{
    public static Preferences Standard { get; } = new(AppFolder.File("preferences.json"));

    private sealed record Content(string? Server = null, WindowFrame? Desktop = null);

    private Content? held;

    private Content Current
    {
        get
        {
            if (held is not null) return held;
            try { held = JsonSerializer.Deserialize<Content>(File.ReadAllBytes(path), Json.Options); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { }
            return held ??= new Content();
        }
        set
        {
            if (value == held) return;
            held = value;
            // Whole or not at all, also when the machine stops in the middle.
            var made = $"{path}.new";
            try
            {
                File.WriteAllBytes(made, JsonSerializer.SerializeToUtf8Bytes(value, Json.Options));
                File.Move(made, path, overwrite: true);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Log.Write($"preferences were not saved: {e.Message}"); }
        }
    }

    public Uri? Server
    {
        get => Current.Server is { } text ? ServerAddress.Parse(text)?.Url : null;
        set => Current = Current with { Server = value?.OriginalString };
    }

    /// <summary>Where the desktop window was.</summary>
    public WindowFrame? Desktop
    {
        get => Current.Desktop;
        set => Current = Current with { Desktop = value };
    }
}
