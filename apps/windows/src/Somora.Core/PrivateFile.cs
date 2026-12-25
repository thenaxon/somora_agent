using System.Text.Json;
using Somora.Core.Platform;

namespace Somora.Core;

/// <summary>A small JSON file only its owner can read (0600, on Windows an ACL and
/// DPAPI), as the server keeps its own secrets.</summary>
public sealed class PrivateFile<TContent>(string path, DevicePlatform? platform = null) where TContent : class
{
    private readonly DevicePlatform platform = platform ?? DevicePlatform.Current;

    public string Path { get; } = path;

    /// <summary>Null when it is not there or cannot be read, whatever the reason.</summary>
    public TContent? Read()
    {
        try { return JsonSerializer.Deserialize<TContent>(platform.Keys.Unprotect(File.ReadAllBytes(Path)), Json.Options); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or System.Security.Cryptography.CryptographicException) { return null; }
    }

    public void Write(TContent content)
    {
        var folder = System.IO.Path.GetDirectoryName(System.IO.Path.GetFullPath(Path))!;
        platform.Storage.MakeFolder(folder);
        // Never readable by others, not even for a moment: made with its
        // rights, then put in place.
        var made = System.IO.Path.Combine(folder, $".{System.IO.Path.GetFileName(Path)}.{Guid.NewGuid().ToString().ToUpperInvariant()}");
        try
        {
            platform.Storage.Create(made, platform.Keys.Protect(Json.Bytes(content)));
            File.Move(made, Path, overwrite: true);
        }
        catch
        {
            try { File.Delete(made); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            throw;
        }
    }
}
