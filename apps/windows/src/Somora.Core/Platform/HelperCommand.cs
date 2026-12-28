namespace Somora.Core.Platform;

/// <summary>What the helper beside the app does besides showing terminals (Somora.Terminal).
/// These need a process of their own on Windows: a background command outlives the app,
/// only who shares a program's console can send it Control-C, and the app cannot replace
/// its own files.</summary>
internal static class HelperCommand
{
    /// <summary>--background &lt;file for the exit code&gt; &lt;program&gt; &lt;arguments…&gt;</summary>
    public const string Background = "--background";
    /// <summary>--interrupt &lt;process&gt;</summary>
    public const string Interrupt = "--interrupt";

    /// <summary>--install &lt;folder with the new version&gt; &lt;the app's folder&gt; &lt;process to wait
    /// for&gt; &lt;file for what went wrong&gt; [&lt;program to start afterwards&gt;]. An older app
    /// calls the newer version's helper this way, so it has to stay as it is.</summary>
    public const string Install = "--install";
    /// <summary>In the app's folder while its files are replaced.</summary>
    public const string InstallFolder = ".update";

    public static string Program { get; } = Path.Combine(AppContext.BaseDirectory, "somora-terminal.exe");

    /// <summary>The job object that holds a background command with all it starts.</summary>
    public static string JobOf(int process) => string.Create(System.Globalization.CultureInfo.InvariantCulture, $@"Local\{DeviceFiles.Own}.background.{process}");
}
