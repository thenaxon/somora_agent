using Somora.Core;

namespace Somora.App;

/// <summary>The server's login key, in a file only the person can read.</summary>
internal static class KeyStore
{
    private static readonly KeyFile file = new(AppFolder.File("keys.json"));

    public static string? Key(Uri server) => file.Key(server);

    /// <summary>Stores the key; null removes it.</summary>
    public static void Set(string? key, Uri server) => file.Set(key, server);
}
