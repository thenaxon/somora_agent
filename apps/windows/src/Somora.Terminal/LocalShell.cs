using System.ComponentModel;
using System.Diagnostics;
using Somora.Core;

namespace Somora.Terminal;

/// <summary>A shell on this very PC is just that: the person's own, in this window. Windows
/// cannot turn this process into it, so this one waits and ends with its code.</summary>
internal static class LocalShell
{
    /// <summary>The newest PowerShell there is, else the command prompt.</summary>
    public static string Program(Func<string, bool> exists, string? path, string system, string? comSpec)
    {
        foreach (var folder in (path ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            // A relative one would mean the folder this happens to run in.
            if (folder.Length > 2 && folder[1] == ':' && exists($@"{folder.TrimEnd('\\')}\pwsh.exe")) return $@"{folder.TrimEnd('\\')}\pwsh.exe";
        }
        var windows = $@"{system}\WindowsPowerShell\v1.0\powershell.exe";
        return exists(windows) ? windows : comSpec ?? $@"{system}\cmd.exe";
    }

    public static (int Code, string Problem) Run(string title)
    {
        var shell = Program(File.Exists, Environment.GetEnvironmentVariable("PATH"), Environment.SystemDirectory, Environment.GetEnvironmentVariable("ComSpec"));
        // Control-C is for the shell. A handler, unlike ignoring it, is not passed on.
        Console.CancelKeyPress += (_, e) => e.Cancel = true;
        Console.Title = string.Concat(title.Where(c => !char.IsControl(c)));
        try
        {
            using var process = Process.Start(new ProcessStartInfo(shell) { UseShellExecute = false, WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) })!;
            process.WaitForExit();
            return (process.ExitCode, "");
        }
        catch (Win32Exception e) { return (1, $"{shell} could not be started: {e.Message}"); }
    }
}
