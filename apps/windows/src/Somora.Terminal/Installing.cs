using System.Diagnostics;
using Somora.Core.Platform;

namespace Somora.Terminal;

/// <summary>Puts a new version of the app in place of the old one, file by file, once the app
/// has ended. Runs from the new version's folder. All of it or nothing: when a step fails,
/// what was there comes back.</summary>
internal static class Installing
{
    /// <summary>Written by the build: the files of a version, so that what a newer one no longer
    /// has can go, and nothing the person put there.</summary>
    public const string List = "files.txt";

    /// <param name="report">Gets what went wrong; the app shows it at its next start.</param>
    /// <param name="program">Started afterwards, whether it worked or not.</param>
    public static int Run(string from, string to, int process, string report, string? program)
    {
        var problem = "";
        try
        {
            WaitForEnd(process, TimeSpan.FromSeconds(60));
            Replace(from, to, TimeSpan.FromSeconds(15));
        }
        catch (UnauthorizedAccessException) { problem = "The installation failed due to not having permission to write the new update."; }
        catch (Exception e) { problem = $"The update could not be installed: {e.Message}"; }
        try { if (problem.Length > 0) File.WriteAllText(report, problem); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        try { if (program is not null) Process.Start(new ProcessStartInfo(program) { UseShellExecute = true, WorkingDirectory = to })?.Dispose(); }
        catch (Exception e) { problem = e.Message; }
        return problem.Length == 0 ? 0 : 1;
    }

    private static void WaitForEnd(int process, TimeSpan patience)
    {
        try
        {
            using var app = Process.GetProcessById(process);
            if (!app.WaitForExit(patience)) throw new IOException("somora did not quit.");
        }
        catch (ArgumentException) { /* It has ended. */ }
    }

    /// <param name="patience">For files still held by what is just ending, or by a virus scanner.</param>
    public static void Replace(string from, string to, TimeSpan patience)
    {
        var files = Directory.GetFiles(from, "*", SearchOption.AllDirectories).Select(f => Path.GetRelativePath(from, f)).ToList();
        var present = files.Concat(Listed(to).Except(files, StringComparer.OrdinalIgnoreCase)).Where(f => File.Exists(Path.Combine(to, f))).ToList();
        var work = Path.Combine(to, HelperCommand.InstallFolder);
        var (made, old) = (Path.Combine(work, "new"), Path.Combine(work, "old"));
        var done = new Stack<(string From, string To)>();
        var waited = Stopwatch.StartNew();

        void Move(string name, string source, string goal)
        {
            var (start, end) = (Path.Combine(source, name), Path.Combine(goal, name));
            Directory.CreateDirectory(Path.GetDirectoryName(end)!);
            Patiently(() => File.Move(start, end));
            done.Push((start, end));
        }
        void Patiently(Action step)
        {
            while (true)
            {
                try
                {
                    step();
                    return;
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException && waited.Elapsed < patience) { Thread.Sleep(200); }
            }
        }

        if (Directory.Exists(work)) Directory.Delete(work, recursive: true);
        try
        {
            // Everything that can go wrong early does so before anything is changed.
            foreach (var file in present) Patiently(() => CheckFree(Path.Combine(to, file)));
            foreach (var file in files)
            {
                var copy = Path.Combine(made, file);
                Directory.CreateDirectory(Path.GetDirectoryName(copy)!);
                File.Copy(Path.Combine(from, file), copy);
            }
            try
            {
                foreach (var file in present) Move(file, to, old);
                foreach (var file in files) Move(file, made, to);
            }
            catch
            {
                waited.Restart();
                while (done.TryPop(out var step)) Patiently(() => File.Move(step.To, step.From));
                throw;
            }
        }
        catch
        {
            // Unless something of the old version is only in there.
            if (done.Count == 0) Remove(work);
            throw;
        }
        Remove(work);
    }

    /// <summary>Only names inside the folder.</summary>
    private static IEnumerable<string> Listed(string folder)
    {
        string[] lines;
        try { lines = File.ReadAllLines(Path.Combine(folder, List)); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return []; }
        return lines.Select(l => l.Trim().Replace('\\', Path.DirectorySeparatorChar)).Where(l => l.Length > 0 && !Path.IsPathRooted(l) && !l.Split(Path.DirectorySeparatorChar).Contains(".."));
    }

    /// <summary>Windows gives a program's file to nobody for writing while it runs.</summary>
    private static void CheckFree(string file)
    {
        using var _ = new FileStream(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
    }

    /// <summary>What stays goes when the app starts (`UpdateStore.Tidy`).</summary>
    private static void Remove(string folder)
    {
        try { Directory.Delete(folder, recursive: true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
}
