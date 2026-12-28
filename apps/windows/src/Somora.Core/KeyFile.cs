namespace Somora.Core;

/// <summary>Login keys by server, in a file only its owner can read.</summary>
public sealed class KeyFile(string path)
{
    private readonly PrivateFile<Dictionary<string, string>> file = new(path);

    public string Path => file.Path;

    public string? Key(Uri server) => file.Read()?.GetValueOrDefault(server.OriginalString);

    /// <summary>Stores the key; null removes it.</summary>
    public void Set(string? key, Uri server)
    {
        var keys = file.Read() ?? [];
        if (key is null) keys.Remove(server.OriginalString);
        else keys[server.OriginalString] = key;
        file.Write(keys);
    }
}
