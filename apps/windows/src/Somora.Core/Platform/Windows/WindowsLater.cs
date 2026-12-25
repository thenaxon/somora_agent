using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Somora.Core.Platform.Windows;

// TODO(phase 5): the parts of "Use this PC with agents" that need Windows.
// Until then an agent's request ends with "fail" and this text, never with
// something half done.

internal static class Later
{
    public static NotImplementedException Phase5(string what) => new($"{what} is not there yet on Windows.");
}

/// <summary>TODO(phase 5). To mind there: RealPath has to come from
/// GetFinalPathNameByHandle, so that short names (SOMORA~1), junctions and
/// `\\?\` paths cannot lead around <see cref="DeviceFiles.IsOwn"/>, and
/// `name:stream` has to be refused.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsFileSystem : IDeviceFileSystem
{
    private static NotImplementedException Not => Later.Phase5("Access to files");
    public string RealPath(string path) => throw Not;
    public DeviceFiles.Stat Stat(string path) => throw Not;
    public DeviceFiles.Stat LinkStat(string path) => throw Not;
    public DeviceFiles.Stat Stat(SafeHandle file) => throw Not;
    public IReadOnlyList<string> Names(string folder) => throw Not;
    public SafeFileHandle OpenForReading(string path) => throw Not;
    public SafeFileHandle OpenForWriting(string path, bool mustBeNew, bool isPrivate) => throw Not;
    public void SetPermissions(SafeHandle file, int permissions) => throw Not;
    public void Write(SafeHandle file, ReadOnlySpan<byte> content) => throw Not;
    public void Replace(string from, string to) => throw Not;
    public void Delete(string path) => throw Not;
    public void MakeFolder(string path) => throw Not;
}

/// <summary>TODO(phase 5): which shell an agent's command gets.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsShell : IShell
{
    public (string, IReadOnlyList<string>) Command(string command) => throw Later.Phase5("Running commands");
}

/// <summary>TODO(phase 5): ConPTY and pipes, in a job object.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsProcessStarter : IProcessStarter
{
    public IDeviceProcess Start(ProcessPlan plan) => throw Later.Phase5("Running commands");
}

/// <summary>TODO(phase 5): a named job object for each.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsBackgroundProcesses : IBackgroundProcesses
{
    private static NotImplementedException Not => Later.Phase5("Running commands in the background");
    public int Start(BackgroundPlan plan) => throw Not;
    public (long Born, bool IsAlive)? Find(int pid) => throw Not;
    public bool GroupLives(int pid) => throw Not;
    public bool Signal(int pid, string name) => throw Not;
}

/// <summary>There is no tmux for Windows, so no sessions and none in `programs`.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsTmux : ITmux
{
    public string? Program => null;
}
