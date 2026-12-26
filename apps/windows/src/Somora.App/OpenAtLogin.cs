using System.Security;
using Microsoft.Win32;

namespace Somora.App;

/// <summary>"Open at Login": an entry in the registry, for this person alone. The installer
/// makes the same one (scripts/installer.iss).</summary>
internal static class OpenAtLogin
{
    private const string Name = "somora";
    private const string Run = @"Software\Microsoft\Windows\CurrentVersion\Run";
    /// <summary>Where the Task Manager and Windows' settings keep what the person switched off
    /// there. An odd first byte means off.</summary>
    private const string Approved = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

    private static string Command => $"\"{Environment.ProcessPath}\"";

    /// <summary>This very copy of the app, and not switched off in Windows' settings.</summary>
    public static bool IsOn
    {
        get
        {
            try { return string.Equals(Read(), Command, StringComparison.OrdinalIgnoreCase) && !IsRefused(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or SecurityException) { return false; }
        }
    }

    /// <summary>Returns what went wrong, or null.</summary>
    public static string? Toggle()
    {
        try
        {
            if (IsOn) Remove();
            else
            {
                using (var run = Registry.CurrentUser.CreateSubKey(Run)) run.SetValue(Name, Command);
                Delete(Approved);
            }
            return null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or SecurityException) { return e.Message; }
    }

    /// <summary>For the uninstaller too. Another copy's entry stays.</summary>
    public static void Remove()
    {
        if (!string.Equals(Read(), Command, StringComparison.OrdinalIgnoreCase)) return;
        Delete(Run);
        Delete(Approved);
    }

    private static string? Read()
    {
        using var run = Registry.CurrentUser.OpenSubKey(Run);
        return run?.GetValue(Name) as string;
    }

    private static bool IsRefused()
    {
        using var approved = Registry.CurrentUser.OpenSubKey(Approved);
        return approved?.GetValue(Name) is byte[] { Length: > 0 } state && (state[0] & 1) == 1;
    }

    private static void Delete(string key)
    {
        using var open = Registry.CurrentUser.OpenSubKey(key, writable: true);
        open?.DeleteValue(Name, throwOnMissingValue: false);
    }
}
