using System.Runtime.InteropServices;
using Somora.Core.Platform.Posix;
using Somora.Core.Platform.Windows;

namespace Somora.Core.Platform;

/// <summary>Everything the logic needs from the system it runs on. The Swift code
/// calls macOS in place; here each part stands behind a small interface.</summary>
public sealed record DevicePlatform(
    IPrivateStorage Storage,
    IKeyProtection Keys,
    IDeviceFileSystem Files,
    IShell Shell,
    IProcessStarter Processes,
    IBackgroundProcesses Background,
    ITmux Tmux,
    IMachineIdentity Machine,
    IScreenSystem Screen)
{
    public static DevicePlatform Current { get; } = Make();

    private static DevicePlatform Make()
    {
        if (OperatingSystem.IsWindows())
        {
            return new(new WindowsPrivateStorage(), new WindowsKeyProtection(), new WindowsFileSystem(), new WindowsShell(), new WindowsProcessStarter(), new WindowsBackgroundProcesses(), new WindowsTmux(), new WindowsMachineIdentity(), new WindowsScreen());
        }
        // For the tests on the build server; a Mac has its own app.
        if (OperatingSystem.IsLinux())
        {
            return new(new PosixPrivateStorage(), new PosixKeyProtection(), new PosixFileSystem(), new PosixShell(), new PosixProcessStarter(), new PosixBackgroundProcesses(), new PosixTmux(), new PosixMachineIdentity(), new PosixScreen());
        }
        throw new PlatformNotSupportedException($"Somora.Core runs on Windows, and on Linux for its tests, not on {RuntimeInformation.OSDescription}.");
    }
}

/// <summary>Files and folders only the person can read: 0600 and 0700, or an ACL.</summary>
public interface IPrivateStorage
{
    /// <summary>With the folders above it. One that is there stays as it is.</summary>
    void MakeFolder(string path);
    /// <summary>A new file that never was readable by others, not even empty.</summary>
    void Create(string path, ReadOnlySpan<byte> content);
    /// <summary>Adds to the end in one go, so that two writers do not mix their lines.</summary>
    void Append(string path, ReadOnlySpan<byte> content);
}

/// <summary>What is done to a secret file's content beside its rights.</summary>
public interface IKeyProtection
{
    byte[] Protect(byte[] content);
    /// <summary>Throws a CryptographicException when it is not this person's.</summary>
    byte[] Unprotect(byte[] content);
}

/// <summary>A file operation the system refused. <see cref="DeviceFiles"/> makes the
/// refusal the server gets out of it.</summary>
/// <param name="code">As Node names them: ENOENT, EACCES, … or E and the number.</param>
/// <param name="text">The system's words for it.</param>
public sealed class FileSystemRefusal(string code, string text) : IOException(text)
{
    public string Code { get; } = code;
}

/// <summary>The few file operations <see cref="DeviceFiles"/> is made of. All paths
/// but the one of <see cref="RealPath"/> are settled already. Everything here throws
/// <see cref="FileSystemRefusal"/>.</summary>
public interface IDeviceFileSystem
{
    /// <summary>Where a path really leads: every link followed, each name as the disk
    /// has it. The rule that closes the app's own folders rests on this.</summary>
    string RealPath(string path);
    /// <summary>Whether it names a file or folder, and not something the system has
    /// besides them that would lead around the rules.</summary>
    bool IsPlain(string path);
    /// <summary>About what a link points to. The mode has the file type as POSIX does
    /// (0o040000 a folder, 0o100000 a file, 0o120000 a link); the server reads it.</summary>
    DeviceFiles.Stat Stat(string path);
    /// <summary>About the link itself.</summary>
    DeviceFiles.Stat LinkStat(string path);
    DeviceFiles.Stat Stat(SafeHandle file);
    IReadOnlyList<string> Names(string folder);
    /// <summary>Must not wait, whatever the path is.</summary>
    Microsoft.Win32.SafeHandles.SafeFileHandle OpenForReading(string path);
    /// <param name="mustBeNew">Refused with EEXIST when it is there; otherwise it is added to its end.</param>
    /// <param name="isPrivate">Made so that nobody else can read it.</param>
    Microsoft.Win32.SafeHandles.SafeFileHandle OpenForWriting(string path, bool mustBeNew, bool isPrivate);
    void SetPermissions(SafeHandle file, int permissions);
    /// <summary>All of it.</summary>
    void Write(SafeHandle file, ReadOnlySpan<byte> content);
    /// <summary>Puts a file in the place of another at once.</summary>
    void Replace(string from, string to);
    void Delete(string path);
    /// <summary>With the folders above it; one that is there is fine.</summary>
    void MakeFolder(string path);
}

/// <summary>How a command runs the way the person would run it.</summary>
public interface IShell
{
    (string Program, IReadOnlyList<string> Arguments) Command(string command);
}

/// <param name="Terminal">With it, the program runs in a terminal of this size.</param>
public sealed record ProcessPlan(string Program, IReadOnlyList<string> Arguments, string Folder, IReadOnlyDictionary<string, string> Environment, TerminalSize? Terminal);

public readonly record struct ProcessEnd(int? Code, string? Signal);

/// <summary>Starts a program in a session of its own, so that stopping it reaches
/// what it started, and nothing of the app's own files goes along.</summary>
public interface IProcessStarter
{
    IDeviceProcess Start(ProcessPlan plan);
}

public interface IDeviceProcess
{
    /// <summary>One in a terminal, two otherwise: output and errors.</summary>
    IReadOnlyList<IProcessOutput> Outputs { get; }
    /// <summary>The program itself; what it started may still run.</summary>
    Task<ProcessEnd> Exited { get; }
    /// <summary>Keys for its terminal, in order. Does not wait.</summary>
    void Type(ReadOnlyMemory<byte> data);
    void Resize(TerminalSize size);
    /// <summary>Asks it and all it started to end.</summary>
    void Ask();
    /// <summary>Ends it and all it started.</summary>
    void Kill();
    /// <summary>Nobody reads or types any more: reads that wait return 0.</summary>
    void Release();
}

/// <summary>One end of a pipe or terminal. Used by one thread, which disposes it.</summary>
public interface IProcessOutput : IDisposable
{
    byte Channel { get; }
    /// <summary>Waits for data; 0 at the end or after <see cref="IDeviceProcess.Release"/>.</summary>
    int Read(Span<byte> buffer);
}

/// <param name="ExitFile">Gets the exit code when the command has ended, in one go.</param>
public sealed record BackgroundPlan(string Command, string Folder, string OutFile, string ErrFile, string ExitFile, IReadOnlyDictionary<string, string> Environment);

/// <summary>Commands that outlive the app, known by a number.</summary>
public interface IBackgroundProcesses
{
    int Start(BackgroundPlan plan);
    /// <summary>When the process of this number began, in any unit that tells it from a
    /// later one; null when there is none.</summary>
    (long Born, bool IsAlive)? Find(int pid);
    /// <summary>Whether anything the command started is left.</summary>
    bool GroupLives(int pid);
    /// <summary>TERM, KILL, INT or HUP to it and what it started; false when nothing is there.</summary>
    bool Signal(int pid, string name);
}

public interface ITmux
{
    /// <summary>Where tmux is, or null.</summary>
    string? Program { get; }
}

/// <summary>What this machine is.</summary>
public interface IMachineIdentity
{
    /// <summary>The same as long as the machine is; only a hash of it leaves (<see cref="ThisMac.Mark"/>).</summary>
    string HardwareNumber { get; }
    string ComputerName { get; }
    string Model { get; }
    /// <summary>"macOS 26.1", "Windows 10.0.26100".</summary>
    string System { get; }
    /// <summary>Where sshd keeps its keys.</summary>
    string SshFolder { get; }
}
