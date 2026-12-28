using System.Reflection;

namespace Somora.App;

/// <summary>What this build is. The number is in Somora.App.csproj and nowhere else.</summary>
internal static class AppVersion
{
    /// <summary>`0.1.0`</summary>
    public static string Text { get; } = typeof(AppVersion).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0] ?? "0";

    /// <summary>`somora-windows/0.1.0 (Windows 10.0.26200; x64)`. Windows 11 calls itself 10.0
    /// too; its builds begin at 22000.</summary>
    public static string UserAgent { get; } = UserAgentOf(Text, Environment.OSVersion.Version);

    public static string UserAgentOf(string app, Version windows) => $"somora-windows/{app} (Windows {windows.ToString(3)}; x64)";

    /// <summary>Set by the project, as a Mac has it in Info.plist.</summary>
    public static string? Setting(string name) =>
        typeof(AppVersion).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().FirstOrDefault(a => a.Key == name)?.Value is { Length: > 0 } value ? value : null;
}
