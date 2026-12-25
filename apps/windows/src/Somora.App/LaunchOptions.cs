using Somora.Core;

namespace Somora.App;

/// <summary>What the app was started with. In normal use there is nothing: the server
/// is remembered. These are for checks.</summary>
internal sealed class LaunchOptions
{
    /// <summary>A server to use for this run only.</summary>
    public Uri? Server { get; }
    public string? KeyFile { get; }
    /// <summary>Debug builds only: lets agents use this PC under this name, with files and
    /// commands, without asking.</summary>
    public string? Device { get; }
    /// <summary>A feed for updates in place of the build's own: HTTPS, or a file or plain HTTP
    /// on this PC. A debug build only looks with one.</summary>
    public Uri? Feed { get; }
    /// <summary>The uninstaller asks for this: takes back what Windows was told about the app,
    /// and ends.</summary>
    public bool Removes { get; }

    /// <param name="arguments">Without the program.</param>
    public LaunchOptions(IEnumerable<string> arguments)
    {
        using var rest = arguments.GetEnumerator();
        string? Next() => rest.MoveNext() ? rest.Current : null;
        while (Next() is { } name)
        {
            switch (name)
            {
                case "--server": Server = Next() is { } address ? ServerAddress.Parse(address)?.Url : null; break;
                case "--key-file": KeyFile = Next(); break;
                case "--feed": Feed = Next() is { } feed && Uri.TryCreate(feed, UriKind.Absolute, out var from) ? from : null; break;
                case "--remove": Removes = true; break;
                case "--device": Device = Next(); break;
            }
        }
    }

    public string? Key
    {
        get
        {
            if (KeyFile is null) return null;
            try { return File.ReadAllText(KeyFile).Trim(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) { return null; }
        }
    }
}
