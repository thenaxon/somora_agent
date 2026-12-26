using System.Security;
using Microsoft.Win32;
using Microsoft.Windows.AppNotifications;

namespace Somora.App;

/// <summary>What the installer left in the registry about this copy (scripts/installer.iss).</summary>
internal static class Installed
{
    private const string Entry = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\{7E0B6B0C-5A0D-4C57-9C39-6D2B3B1F5C11}_is1";

    /// <summary>An update replaces the files without the installer, so the version in Windows'
    /// list of apps would stay the old one.</summary>
    public static void TellVersion()
    {
        try
        {
            using var entry = Registry.CurrentUser.OpenSubKey(Entry, writable: true);
            if (entry?.GetValue("InstallLocation") is not string place || !Path.TrimEndingDirectorySeparator(place).Equals(Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory), StringComparison.OrdinalIgnoreCase)) return;
            if (entry.GetValue("DisplayVersion") as string != AppVersion.Text) entry.SetValue("DisplayVersion", AppVersion.Text);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or SecurityException) { Log.Write($"the list of apps was not changed: {e.Message}"); }
    }

    /// <summary>For the uninstaller (`--remove`): what the app itself told Windows.</summary>
    public static void Forget()
    {
        try { OpenAtLogin.Remove(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or SecurityException) { }
        // Without a package this holds the app's name, picture and program for notices.
        try { if (AppNotificationManager.IsSupported()) AppNotificationManager.Default.UnregisterAll(); }
        catch (Exception) { /* Nobody is there to read it. */ }
    }
}
