using System.Diagnostics;
using Microsoft.Win32;
using Somora.Core;

namespace Somora.App;

/// <summary>"Install somora on this PC": the server in a WSL distribution of the app's own,
/// set up by `install-somora.ps1` in a window of its own, because the setup assistant asks
/// questions on the way. The app waits for the server and signs in with its key file, so
/// nothing has to be typed over (`InstallHere` on a Mac).</summary>
internal static class InstallHere
{
    public const string Distribution = "somora";
    /// <summary>Keeps WSL running from every sign-in on; the script makes it.</summary>
    public const string KeepAlive = "somora WSL (app)";
    /// <summary>In the distribution: the app made it. One of the same name made by hand is
    /// neither used nor removed.</summary>
    private const string Mark = "/etc/somora-app";
    public static readonly Uri Local = new($"http://127.0.0.1:{ServerAddress.DefaultPort}");
    private static readonly HttpClient probe = new() { Timeout = TimeSpan.FromSeconds(3) };

    private static string Script => Path.Combine(AppContext.BaseDirectory, "install-somora.ps1");

    /// <summary>The script in its window, or null when it did not start.</summary>
    public static Process? Start()
    {
        try { return Process.Start(new ProcessStartInfo("powershell.exe", $"-NoProfile -ExecutionPolicy Bypass -File \"{Script}\"") { UseShellExecute = true }); }
        catch (Exception e)
        {
            Log.Write($"installer did not open: {e.Message}");
            return null;
        }
    }

    /// <param name="Ended">The installer's window closed without a server running.</param>
    /// <param name="Restart">It installed WSL, which needs Windows restarted first (exit 2).</param>
    public sealed record Waited(Uri? Server, string? Key, bool Ended, bool Restart = false);

    /// <summary>Whether the app's WSL distribution is there (WSL lists its distributions
    /// for the user under Lxss).</summary>
    public static bool IsInstalled
    {
        get
        {
            try
            {
                using var lxss = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Lxss");
                return lxss?.GetSubKeyNames().Any(id =>
                {
                    using var entry = lxss.OpenSubKey(id);
                    return string.Equals(entry?.GetValue("DistributionName") as string, Distribution, StringComparison.OrdinalIgnoreCase);
                }) ?? false;
            }
            catch (Exception e) when (e is System.Security.SecurityException or UnauthorizedAccessException or IOException) { return false; }
        }
    }

    /// <summary>Waits until somora answers here and its key can be read, until the window is
    /// closed (cancelled), or until the installer has ended some time ago without it.</summary>
    /// <summary>install-somora.ps1's exit after it installed WSL.</summary>
    public const int RestartCode = 2;

    public static async Task<Waited> WaitForServer(Process installer, CancellationToken cancel)
    {
        DateTime? ended = null;
        while (!cancel.IsCancellationRequested)
        {
            try
            {
                using var answer = await probe.GetAsync(new Uri(Local, "auth/status"), cancel);
                if (answer.IsSuccessStatusCode && IsInstalled && await Key(cancel) is { } key) return new(Local, key, false);
            }
            catch (Exception e) when (e is HttpRequestException or TaskCanceledException) { }
            // The service may still be starting when the window closes.
            if (installer.HasExited) ended ??= DateTime.UtcNow;
            // Nothing more comes after WSL was installed: Windows has to restart first.
            if (ended is not null && installer.ExitCode == RestartCode) return new(null, null, true, Restart: true);
            if (DateTime.UtcNow - ended > TimeSpan.FromSeconds(30)) return new(null, null, true);
            try { await Task.Delay(TimeSpan.FromSeconds(3), cancel); }
            catch (TaskCanceledException) { break; }
        }
        return new(null, null, false);
    }

    /// <summary>`~/.somora/server.key` of the distribution's user, once its own server is the one
    /// listening: the key is not handed to whatever else answers on the port. (A program of
    /// this Windows user could read the file anyway.)</summary>
    private static async Task<string?> Key(CancellationToken cancel)
    {
        var (code, output, _) = await Wsl(cancel, "-d", Distribution, "--exec", "bash", "-lc",
            $"test -f {Mark} && systemctl --user is-active --quiet somora && ss -Hltn 'sport = :{ServerAddress.DefaultPort}' | grep -q . && cat ~/.somora/server.key");
        var key = output.Trim();
        return code == 0 && key.Length > 0 ? key : null;
    }

    /// <summary>The server stops and stays off, the task at sign-in goes, WSL lets the
    /// distribution end. Its files, the agents' data among them, stay: deleting them is
    /// for the person (`wsl --unregister somora`). Returns what went wrong, or null.</summary>
    public static async Task<string?> Remove()
    {
        var (ours, _, _) = await Wsl(default, "-d", Distribution, "-u", "root", "--exec", "test", "-f", Mark);
        if (ours != 0) return $"The WSL distribution '{Distribution}' was not made by this app; it stays as it is.";
        var problems = new List<string>();
        var (stopped, _, said) = await Wsl(default, "-d", Distribution, "--exec", "bash", "-lc", "systemctl --user disable --now somora");
        if (stopped != 0) problems.Add($"The server did not stop: {said.Trim()}");
        // The name is the app's own (by hand it is another); none is fine.
        var (found, _, _) = await Run("schtasks.exe", default, "/Query", "/TN", KeepAlive);
        if (found == 0)
        {
            var (removed, _, told) = await Run("schtasks.exe", default, "/Delete", "/TN", KeepAlive, "/F");
            if (removed != 0) problems.Add($"The task '{KeepAlive}' stays: {told.Trim()}");
        }
        await Wsl(default, "--terminate", Distribution);
        return problems.Count == 0 ? null : string.Join("\n", problems);
    }

    private static Task<(int Code, string Output, string Errors)> Wsl(CancellationToken cancel, params string[] arguments) => Run("wsl.exe", cancel, arguments);

    private static async Task<(int Code, string Output, string Errors)> Run(string program, CancellationToken cancel, params string[] arguments)
    {
        var start = new ProcessStartInfo(program) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        // wsl.exe writes UTF-16 unless told otherwise.
        start.Environment["WSL_UTF8"] = "1";
        try
        {
            using var process = Process.Start(start)!;
            var output = process.StandardOutput.ReadToEndAsync(cancel);
            var errors = process.StandardError.ReadToEndAsync(cancel);
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            limit.CancelAfter(TimeSpan.FromSeconds(60));
            await process.WaitForExitAsync(limit.Token);
            return (process.ExitCode, await output, await errors);
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or OperationCanceledException or InvalidOperationException)
        {
            return (-1, "", e.Message);
        }
    }
}
