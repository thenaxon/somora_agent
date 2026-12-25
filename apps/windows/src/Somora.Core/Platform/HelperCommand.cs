namespace Somora.Core.Platform;

/// <summary>What the helper beside the app does besides showing terminals (Somora.Terminal).
/// These need a process of their own on Windows: a background command outlives the app,
/// and only who shares a program's console can send it Control-C.</summary>
internal static class HelperCommand
{
    /// <summary>--background &lt;file for the exit code&gt; &lt;program&gt; &lt;arguments…&gt;</summary>
    public const string Background = "--background";
    /// <summary>--interrupt &lt;process&gt;</summary>
    public const string Interrupt = "--interrupt";

    public static string Program { get; } = Path.Combine(AppContext.BaseDirectory, "somora-terminal.exe");

    /// <summary>The job object that holds a background command with all it starts.</summary>
    public static string JobOf(int process) => string.Create(System.Globalization.CultureInfo.InvariantCulture, $@"Local\{DeviceFiles.Own}.background.{process}");
}
