using Somora.Core;
using Somora.Core.Platform;

namespace Somora.App;

/// <summary>Everything the app keeps: keys, preferences, the web pages' store with
/// the login cookie, the log. Agents are kept out of it (<see cref="DeviceFiles.IsOwn"/>).</summary>
internal static class AppFolder
{
    public static string Path { get; } = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DeviceFiles.Own);

    /// <summary>What background commands write (on a Mac ~/Library/Logs/somora). Not in the
    /// app's own folder: agents read there what came out.</summary>
    public static string JobOutput { get; } = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "somora", "Logs");

    public static string File(string name) => System.IO.Path.Combine(Path, name);

    /// <summary>Before anything else makes it: only then is it the person's alone, and
    /// what is put into it takes that over.</summary>
    public static void Make() => DevicePlatform.Current.Storage.MakeFolder(Path);
}
