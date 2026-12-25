using System.Diagnostics;
using System.Globalization;

namespace Somora.App;

/// <summary>The counterpart of the system's log on a Mac: a file, started anew with
/// the app. Says what happened, never what a page or a person wrote.</summary>
internal static class Log
{
    private static readonly Lock writing = new();
    /// <summary>Null until the app starts, so that tests leave the person's log alone.</summary>
    private static string? path;

    public static void Start()
    {
        path = AppFolder.File("app.log");
        Try(() => File.WriteAllText(path, ""));
    }

    public static void Write(string text)
    {
        Trace.WriteLine(text);
        if (path is not null) Try(() => File.AppendAllText(path, $"{DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture)} {text}{Environment.NewLine}"));
    }

    private static void Try(Action write)
    {
        lock (writing)
        {
            try { write(); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }
}
