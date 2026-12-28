using System.Globalization;
using System.Net.NetworkInformation;
using Somora.Core.Platform;

namespace Somora.Core;

/// <summary>The answer to `info`.</summary>
public sealed record DeviceInfo(string Home, string User, string Host, string Os, string Uptime)
{
    public static DeviceInfo Now() => new(HomeFolder, Environment.UserName, HostName, System, UptimeText(TimeSpan.FromMilliseconds(Environment.TickCount64)));

    /// <summary>"up 3 days, 4:05"</summary>
    internal static string UptimeText(TimeSpan since)
    {
        var minutes = Math.Max(0, (long)since.TotalMinutes);
        var days = minutes / 1440;
        return string.Create(CultureInfo.InvariantCulture, $"up {(days > 0 ? $"{days} day{(days == 1 ? "" : "s")}, " : "")}{minutes % 1440 / 60}:{minutes % 60:00}");
    }

    public static string HomeFolder => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    /// <summary>For a program that needs no folder: "/", or the system's drive.</summary>
    public static string RootFolder => Path.GetPathRoot(Environment.SystemDirectory) is { Length: > 0 } root ? root : "/";

    /// <summary>What the system calls itself, without asking the network.</summary>
    public static string HostName => IPGlobalProperties.GetIPGlobalProperties().HostName;

    public static string System => DevicePlatform.Current.Machine.System;

    public static DateTimeOffset StartOfMachine => DateTimeOffset.UtcNow - TimeSpan.FromMilliseconds(Environment.TickCount64);

    /// <summary>The public keys sshd shows, by which the server sees that an SSH
    /// resource is this same machine.</summary>
    public static IReadOnlyList<string> HostKeys(string? folder = null)
    {
        try
        {
            return [.. Directory.EnumerateFiles(folder ?? DevicePlatform.Current.Machine.SshFolder, "ssh_host_*.pub").Order(StringComparer.Ordinal).Select(Key).OfType<string>()];
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return []; }
    }

    private static string? Key(string path)
    {
        try { return File.ReadAllText(path).Split(' ', StringSplitOptions.RemoveEmptyEntries) is { Length: > 1 } parts ? parts[1] : null; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }
}
