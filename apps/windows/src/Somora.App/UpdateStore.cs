using System.ComponentModel;
using System.Diagnostics;
using System.IO.Compression;
using System.Text.Json;
using NetSparkleUpdater.AppCastHandlers;
using Somora.Core;
using Somora.Core.Platform;

namespace Somora.App;

/// <summary>Holds a version that was downloaded until it is put in place of this one. Not even
/// Windows can replace files of a program that runs, so a helper does it once the app has
/// ended: the new version's own, which holds none of the old files.</summary>
/// <param name="folder">In the app's folder, which agents cannot reach.</param>
/// <param name="target">The folder this app runs from.</param>
internal sealed class UpdateStore(string folder, string target)
{
    public static UpdateStore Standard { get; } = new(AppFolder.File("Updates"), Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory));

    /// <param name="Files">The folder with the new version.</param>
    /// <param name="Target">The one it is for: there may be several copies of the app.</param>
    /// <param name="IsTried">It was tried and may have failed: not again at the start, or the
    /// app would never open.</param>
    public sealed record Staged(string Version, string Files, string Target, DateTimeOffset Since, bool IsTried = false);

    /// <summary>The person may have installed a still newer one by hand meanwhile.</summary>
    public static bool IsNewer(string version, string have) => SemVerLike.Parse(version).CompareTo(SemVerLike.Parse(have)) > 0;

    private string Note => Path.Combine(folder, "ready.json");
    private string Report => Path.Combine(folder, "failed.txt");
    public string Download => Path.Combine(folder, "download.zip");

    /// <summary>What waits to be installed here.</summary>
    public Staged? Ready
    {
        get
        {
            try
            {
                var staged = JsonSerializer.Deserialize<Staged>(File.ReadAllBytes(Note), Json.Options);
                return staged is not null && staged.Target == target && Directory.Exists(staged.Files) ? staged : null;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { return null; }
        }
    }

    public void Make() => Directory.CreateDirectory(folder);

    /// <summary>Unpacks <see cref="Download"/>, whose signature was checked.</summary>
    public void Unpack(string version)
    {
        // A name of its own each time: an old one may still be in use.
        var place = Path.Combine(folder, Guid.NewGuid().ToString("N")[..8]);
        try
        {
            ZipFile.ExtractToDirectory(Download, place);
            // The archive holds one folder with everything in it.
            var files = new[] { place }.Concat(Directory.GetDirectories(place)).FirstOrDefault(f => File.Exists(Path.Combine(f, HelperName)) && File.Exists(Path.Combine(f, ProgramName)))
                ?? throw new InvalidDataException("no app in the archive");
            Write(new(version, files, target, DateTimeOffset.Now));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidDataException or NotSupportedException)
        {
            Remove(place);
            throw new UpdateProblem("An error occurred while extracting the archive. Please try again later.", e);
        }
        finally { Remove(Download); }
        Tidy();
    }

    private void Write(Staged staged) => File.WriteAllBytes(Note, JsonSerializer.SerializeToUtf8Bytes(staged, Json.Options));

    /// <summary>Whether something of the app would keep its files from being replaced: open
    /// terminals and background commands of agents run in its helper.</summary>
    public bool IsInUse
    {
        get
        {
            var helper = Path.Combine(target, HelperName);
            try
            {
                using var file = new FileStream(helper, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
                return false;
            }
            catch (FileNotFoundException) { return false; }
            // Without the right to write, the helper says so afterwards.
            catch (UnauthorizedAccessException) { return false; }
            catch (IOException) { return true; }
        }
    }

    /// <summary>Starts the helper, which waits until this app has ended.</summary>
    /// <param name="relaunches">Opens the app again afterwards, whether it worked or not.</param>
    /// <returns>False when it did not start.</returns>
    public bool Install(bool relaunches, Func<ProcessStartInfo, bool>? start = null)
    {
        if (Ready is not { } staged) return false;
        try
        {
            Write(staged with { IsTried = true });
            if ((start ?? Begin)(Command(staged, relaunches))) return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or Win32Exception) { Log.Write($"the update was not started: {e.Message}"); }
        return false;
    }

    private ProcessStartInfo Command(Staged staged, bool relaunches) => new(
        Path.Combine(staged.Files, HelperName),
        [HelperCommand.Install, staged.Files, target, Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture), Report, .. relaunches ? [Path.Combine(target, ProgramName)] : Array.Empty<string>()])
    {
        UseShellExecute = false,
        CreateNoWindow = true,
        WorkingDirectory = folder,
    };

    private static bool Begin(ProcessStartInfo command)
    {
        using var process = Process.Start(command);
        return process is not null;
    }

    /// <summary>Before the app opens anything: a version that waited for "Quit somora" when
    /// Windows was shut down instead. True: this app has to end.</summary>
    public bool InstallAtStart(string version, Func<ProcessStartInfo, bool>? start = null) =>
        Ready is { IsTried: false } staged && IsNewer(staged.Version, version) && !IsInUse && Install(relaunches: true, start);

    /// <summary>What went wrong the last time, once.</summary>
    public string? TakeReport()
    {
        try
        {
            var text = File.ReadAllText(Report).Trim();
            File.Delete(Report);
            return text.Length == 0 ? null : text;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    /// <summary>Away with what waits.</summary>
    public void Clear()
    {
        Remove(Note);
        Tidy();
    }

    /// <summary>Away with everything that is neither waiting nor said. The helper may just be
    /// ending; what it holds goes the next time.</summary>
    public void Tidy()
    {
        if (!Directory.Exists(folder)) return;
        var kept = Ready;
        if (kept is null) Remove(Note);
        foreach (var entry in Directory.GetFileSystemEntries(folder))
        {
            if (entry == Note || entry == Report || (kept is not null && (kept.Files + Path.DirectorySeparatorChar).StartsWith(entry + Path.DirectorySeparatorChar, StringComparison.Ordinal))) continue;
            Remove(entry);
        }
        Remove(Path.Combine(target, HelperCommand.InstallFolder));
    }

    private static void Remove(string path)
    {
        try
        {
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
            else File.Delete(path);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    private const string HelperName = "somora-terminal.exe", ProgramName = "Somora.exe";
}
