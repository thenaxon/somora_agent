using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Somora.Core.Platform.Posix;

[SupportedOSPlatform("linux")]
internal sealed class PosixPrivateStorage : IPrivateStorage
{
    private const UnixFileMode OwnerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    public void MakeFolder(string path) => Directory.CreateDirectory(path, OwnerOnly);

    public void Create(string path, ReadOnlySpan<byte> content)
    {
        using var file = Libc.OpenFile(path, Libc.WriteOnly | Libc.Create | Libc.Exclusive, 0x180 /* 0600 */);
        Libc.WriteAll(file, content);
    }

    public void Append(string path, ReadOnlySpan<byte> content)
    {
        using var file = Libc.OpenFile(path, Libc.WriteOnly | Libc.Append | Libc.Create, 0x180 /* 0600 */);
        Libc.WriteAll(file, content);
    }
}

/// <summary>As on the Mac: the rights of the file are the protection.</summary>
internal sealed class PosixKeyProtection : IKeyProtection
{
    public byte[] Protect(byte[] content) => content;
    public byte[] Unprotect(byte[] content) => content;
}

[SupportedOSPlatform("linux")]
internal sealed class PosixFileSystem : IDeviceFileSystem
{
    private const int Here = -100, NoFollow = 0x100, EmptyPath = 0x1000;
    private const uint Basic = 0x7ff;

    public bool IsPlain(string path) => true;

    public string RealPath(string path)
    {
        var real = Libc.RealPath(path, 0);
        if (real == 0) throw Libc.Refusal();
        try { return Marshal.PtrToStringUTF8(real)!; } finally { Libc.Free(real); }
    }

    private static DeviceFiles.Stat Of(int result, in Libc.StatX s) => result == 0 ? new((long)s.Size, s.Changed, s.Mode) : throw Libc.Refusal();

    public DeviceFiles.Stat Stat(string path) => Of(Libc.Stat(Here, path, 0, Basic, out var s), s);
    public DeviceFiles.Stat LinkStat(string path) => Of(Libc.Stat(Here, path, NoFollow, Basic, out var s), s);
    public DeviceFiles.Stat Stat(SafeHandle file) => Of(Libc.Stat(file, "", EmptyPath, Basic, out var s), s);

    public IReadOnlyList<string> Names(string folder)
    {
        // Only to hear the system's own reason when it refuses.
        var there = Libc.OpenFolder(folder);
        if (there == 0) throw Libc.Refusal();
        _ = Libc.CloseFolder(there);
        return [.. Directory.EnumerateFileSystemEntries(folder).Select(e => Path.GetFileName(e))];
    }

    // Without NonBlocking a named pipe would wait for a writer forever.
    public SafeFileHandle OpenForReading(string path) => Libc.OpenFile(path, Libc.ReadOnly | Libc.NonBlocking);

    public SafeFileHandle OpenForWriting(string path, bool mustBeNew, bool isPrivate) =>
        Libc.OpenFile(path, Libc.WriteOnly | Libc.Create | Libc.NonBlocking | (mustBeNew ? Libc.Exclusive : Libc.Append), isPrivate ? 0x180u /* 0600 */ : 0x1B6u /* 0666 */);

    public void SetPermissions(SafeHandle file, int permissions)
    {
        if (Libc.ChangeMode(file, (uint)permissions) != 0) throw Libc.Refusal();
    }

    public void Write(SafeHandle file, ReadOnlySpan<byte> content) => Libc.WriteAll(file, content);

    public void Replace(string from, string to)
    {
        if (Libc.Rename(from, to) != 0) throw Libc.Refusal();
    }

    public void Delete(string path)
    {
        if (Libc.Unlink(path) != 0) throw Libc.Refusal();
    }

    public void MakeFolder(string path)
    {
        if (Directory.Exists(path)) return;
        if (Path.GetDirectoryName(path) is { Length: > 0 } above) MakeFolder(above);
        if (Libc.MakeFolder(path, 0x1FF /* 0777 */) == 0) return;
        var problem = Libc.Refusal();
        // Somebody else was quicker.
        if (!Directory.Exists(path)) throw problem;
    }
}

[SupportedOSPlatform("linux")]
internal sealed class PosixTmux : ITmux
{
    // The Mac app's places, and where Linux has it.
    public string? Program => new[] { "/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", $"{DeviceInfo.HomeFolder}/.local/bin", "/usr/bin" }
        .Select(f => $"{f}/tmux").FirstOrDefault(p => Libc.Access(p, 1) == 0);
}

[SupportedOSPlatform("linux")]
internal sealed class PosixMachineIdentity : IMachineIdentity
{
    private static string Read(string path)
    {
        try { return File.ReadAllText(path).Trim(); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return ""; }
    }

    public string HardwareNumber => Read("/etc/machine-id") is { Length: > 0 } id ? id : ComputerName;
    public string ComputerName => DeviceInfo.HostName;
    public string Model => Read("/sys/class/dmi/id/product_name");
    public string System
    {
        get
        {
            var v = Environment.OSVersion.Version;
            return $"Linux {v.Major}.{v.Minor}{(v.Build > 0 ? $".{v.Build}" : "")}";
        }
    }
    public string SshFolder => "/etc/ssh";
}
