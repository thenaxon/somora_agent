using System.Text.Json;
using Somora.Core;

namespace Somora.App;

/// <summary>A window that was open, to bring it back.</summary>
internal sealed record SavedWindow(SingleView View, WindowFrame Frame, bool KeepOnTop);

/// <summary>What the app remembers between starts. The key is in a file of its own
/// (<see cref="KeyStore"/>).</summary>
internal sealed class Preferences(string path)
{
    public static Preferences Standard { get; } = new(AppFolder.File("preferences.json"));

    /// <summary>The lists stay raw until they are asked for, so that one that cannot be
    /// read takes nothing else with it.</summary>
    private sealed record Content(string? Server = null, WindowFrame? Desktop = null, Dictionary<string, JsonElement>? Windows = null, Dictionary<string, string?>? Display = null, JsonElement? Updates = null);

    private Content? held;

    private Content Current
    {
        get
        {
            if (held is not null) return held;
            try { held = JsonSerializer.Deserialize<Content>(WithoutMark(File.ReadAllBytes(path)), Json.Options); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            catch (JsonException e)
            {
                // The next save would write over what the person had: it is kept beside it.
                var kept = $"{path}.unreadable";
                try { File.Copy(path, kept, overwrite: true); } catch (Exception copy) when (copy is IOException or UnauthorizedAccessException) { kept = "nowhere"; }
                Log.Write($"preferences could not be read ({e.Message}); the file is kept as {kept}");
            }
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

    /// <summary>A file saved by Notepad or PowerShell 5.1 may start with the UTF-8 byte order
    /// mark, which the JSON reader does not take.</summary>
    internal static ReadOnlySpan<byte> WithoutMark(byte[] bytes) =>
        bytes.AsSpan().StartsWith((ReadOnlySpan<byte>)[0xEF, 0xBB, 0xBF]) ? bytes.AsSpan(3) : bytes;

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

    public UpdateChoices Updates
    {
        get
        {
            try { return Current.Updates?.Deserialize<UpdateChoices>(Json.Options) ?? new(); }
            catch (Exception e) when (e is JsonException or NotSupportedException) { return new(); }
        }
        set => Current = Current with { Updates = JsonSerializer.SerializeToElement(value, Json.Options) };
    }

    /// <summary>The windows open on a server. Each server has its own list: names and
    /// paths of one mean nothing on another.</summary>
    public IReadOnlyList<SavedWindow> Windows(Uri server)
    {
        if (Current.Windows?.TryGetValue(server.OriginalString, out var list) != true) return [];
        try { return list.Deserialize<List<SavedWindow>>(Json.Options)?.Where(w => w is not null).ToList() ?? []; }
        catch (Exception e) when (e is JsonException or NotSupportedException) { return []; }
    }

    public void SetWindows(IReadOnlyList<SavedWindow> windows, Uri server) =>
        Current = Current with { Windows = new(Current.Windows ?? []) { [server.OriginalString] = JsonSerializer.SerializeToElement(windows, Json.Options) } };

    /// <summary>The web client's display settings, for windows with a store of their own
    /// (see `WebWindow`).</summary>
    public IReadOnlyDictionary<string, string> Display =>
        (Current.Display ?? []).Where(d => d.Value is not null).ToDictionary(d => d.Key, d => d.Value!);

    /// <summary>Stores one of them; null removes it.</summary>
    public void SetDisplay(string key, string? value)
    {
        var next = new Dictionary<string, string?>(Current.Display ?? []);
        if (value is null) next.Remove(key);
        else next[key] = value;
        Current = Current with { Display = next };
    }
}
