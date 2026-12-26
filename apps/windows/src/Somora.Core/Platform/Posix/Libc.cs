using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Somora.Core.Platform.Posix;

/// <summary>The system calls .NET has no way for. The numbers are Linux's.</summary>
[SupportedOSPlatform("linux")]
internal static unsafe partial class Libc
{
    private const string Name = "libc.so.6";

    public const int ReadOnly = 0, WriteOnly = 1, ReadWrite = 2, Create = 0x40, Exclusive = 0x80, NoTerminal = 0x100, Append = 0x400, NonBlocking = 0x800, CloseOnExec = 0x80000;
    public const int Eintr = 4, Eagain = 11, Einval = 22;
    public const int NoHang = 1;
    public const short PollIn = 1, PollOut = 4;

    /// <summary>struct statx, as far as it is used.</summary>
    [StructLayout(LayoutKind.Explicit, Size = 256)]
    public struct StatX
    {
        [FieldOffset(28)] public ushort Mode;
        [FieldOffset(40)] public ulong Size;
        [FieldOffset(112)] public long Changed;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Poll
    {
        public int Fd;
        public short Events;
        public short Result;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WindowSize
    {
        public ushort Rows, Cols, Width, Height;
    }

    /// <summary>struct passwd of glibc.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct Person
    {
        public nint Name, Password;
        public uint User, Group;
        public nint About, Home, Shell;
    }

    [LibraryImport(Name, EntryPoint = "open", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial int Open(string path, int flags, uint mode);
    [LibraryImport(Name, EntryPoint = "close")]
    public static partial int Close(int fd);
    [LibraryImport(Name, EntryPoint = "read", SetLastError = true)]
    public static partial nint Read(int fd, byte* buffer, nuint count);
    [LibraryImport(Name, EntryPoint = "write", SetLastError = true)]
    public static partial nint Write(SafeHandle fd, byte* buffer, nuint count);
    [LibraryImport(Name, EntryPoint = "write", SetLastError = true)]
    public static partial nint Write(int fd, byte* buffer, nuint count);
    [LibraryImport(Name, EntryPoint = "fchmod", SetLastError = true)]
    public static partial int ChangeMode(SafeHandle fd, uint mode);
    [LibraryImport(Name, EntryPoint = "statx", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial int Stat(int folder, string path, int flags, uint mask, out StatX stat);
    [LibraryImport(Name, EntryPoint = "statx", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial int Stat(SafeHandle file, string path, int flags, uint mask, out StatX stat);
    [LibraryImport(Name, EntryPoint = "realpath", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial nint RealPath(string path, nint into);
    [LibraryImport(Name, EntryPoint = "free")]
    public static partial void Free(nint memory);
    [LibraryImport(Name, EntryPoint = "rename", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial int Rename(string from, string to);
    [LibraryImport(Name, EntryPoint = "unlink", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial int Unlink(string path);
    [LibraryImport(Name, EntryPoint = "mkdir", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial int MakeFolder(string path, uint mode);
    [LibraryImport(Name, EntryPoint = "opendir", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial nint OpenFolder(string path);
    [LibraryImport(Name, EntryPoint = "closedir")]
    public static partial int CloseFolder(nint folder);
    [LibraryImport(Name, EntryPoint = "access", StringMarshalling = StringMarshalling.Utf8)]
    public static partial int Access(string path, int mode);
    [LibraryImport(Name, EntryPoint = "getuid")]
    public static partial uint UserId();
    [LibraryImport(Name, EntryPoint = "getpwuid")]
    public static partial Person* PersonOf(uint user);

    [LibraryImport(Name, EntryPoint = "pipe2", SetLastError = true)]
    public static partial int Pipe(int* ends, int flags);
    [LibraryImport(Name, EntryPoint = "eventfd", SetLastError = true)]
    public static partial int EventFd(uint start, int flags);
    [LibraryImport(Name, EntryPoint = "poll", SetLastError = true)]
    public static partial int Wait(Poll* on, nuint count, int milliseconds);

    [LibraryImport(Name, EntryPoint = "posix_openpt", SetLastError = true)]
    public static partial int OpenTerminal(int flags);
    [LibraryImport(Name, EntryPoint = "grantpt", SetLastError = true)]
    public static partial int GrantTerminal(int fd);
    [LibraryImport(Name, EntryPoint = "unlockpt", SetLastError = true)]
    public static partial int UnlockTerminal(int fd);
    /// <summary>Returns the problem instead of setting it.</summary>
    [LibraryImport(Name, EntryPoint = "ptsname_r")]
    public static partial int TerminalName(int fd, byte* name, nuint size);
    [LibraryImport(Name, EntryPoint = "ioctl", SetLastError = true)]
    public static partial int Control(SafeHandle fd, nuint request, WindowSize* size);
    public const nuint SetWindowSize = 0x5414;

    [LibraryImport(Name, EntryPoint = "killpg", SetLastError = true)]
    public static partial int SignalGroup(int group, int signal);
    [LibraryImport(Name, EntryPoint = "waitpid", SetLastError = true)]
    public static partial int WaitFor(int pid, out int status, int options);

    [LibraryImport(Name, EntryPoint = "posix_spawn", StringMarshalling = StringMarshalling.Utf8)]
    public static partial int Spawn(out int pid, string path, void* actions, void* attributes, nint* arguments, nint* environment);
    [LibraryImport(Name, EntryPoint = "posix_spawn_file_actions_init")]
    public static partial int ActionsInit(void* actions);
    [LibraryImport(Name, EntryPoint = "posix_spawn_file_actions_destroy")]
    public static partial int ActionsDestroy(void* actions);
    [LibraryImport(Name, EntryPoint = "posix_spawn_file_actions_addopen", StringMarshalling = StringMarshalling.Utf8)]
    public static partial int ActionsOpen(void* actions, int fd, string path, int flags, uint mode);
    [LibraryImport(Name, EntryPoint = "posix_spawn_file_actions_adddup2")]
    public static partial int ActionsDuplicate(void* actions, int fd, int to);
    [LibraryImport(Name, EntryPoint = "posix_spawn_file_actions_addchdir_np", StringMarshalling = StringMarshalling.Utf8)]
    public static partial int ActionsFolder(void* actions, string path);
    [LibraryImport(Name, EntryPoint = "posix_spawn_file_actions_addclosefrom_np")]
    public static partial int ActionsCloseFrom(void* actions, int fd);
    [LibraryImport(Name, EntryPoint = "posix_spawnattr_init")]
    public static partial int AttributesInit(void* attributes);
    [LibraryImport(Name, EntryPoint = "posix_spawnattr_destroy")]
    public static partial int AttributesDestroy(void* attributes);
    [LibraryImport(Name, EntryPoint = "posix_spawnattr_setflags")]
    public static partial int AttributesFlags(void* attributes, short flags);
    [LibraryImport(Name, EntryPoint = "posix_spawnattr_setsigdefault")]
    public static partial int AttributesDefaultSignals(void* attributes, void* signals);
    [LibraryImport(Name, EntryPoint = "posix_spawnattr_setsigmask")]
    public static partial int AttributesSignalMask(void* attributes, void* signals);
    [LibraryImport(Name, EntryPoint = "sigfillset")]
    public static partial int AllSignals(void* signals);
    [LibraryImport(Name, EntryPoint = "sigemptyset")]
    public static partial int NoSignals(void* signals);

    public static readonly IReadOnlyDictionary<string, int> Signals = new Dictionary<string, int>
    {
        ["HUP"] = 1, ["INT"] = 2, ["QUIT"] = 3, ["ILL"] = 4, ["TRAP"] = 5, ["ABRT"] = 6, ["BUS"] = 7, ["KILL"] = 9, ["SEGV"] = 11, ["PIPE"] = 13, ["TERM"] = 15, ["CONT"] = 18,
    };

    /// <summary>The last problem as a refusal.</summary>
    public static FileSystemRefusal Refusal() => Refusal(Marshal.GetLastPInvokeError());

    public static FileSystemRefusal Refusal(int number)
    {
        var name = number switch { 1 => "EPERM", 2 => "ENOENT", 13 => "EACCES", 17 => "EEXIST", 20 => "ENOTDIR", 21 => "EISDIR", _ => $"E{number}" };
        return new FileSystemRefusal(name, Marshal.GetPInvokeErrorMessage(number));
    }

    /// <summary>A path cannot hold a zero, and would end at it without a word.</summary>
    public static SafeFileHandle OpenFile(string path, int flags, uint mode = 0)
    {
        var fd = Open(path, flags | CloseOnExec, mode);
        return fd >= 0 ? new SafeFileHandle(fd, ownsHandle: true) : throw Refusal();
    }

    public static void WriteAll(SafeHandle file, ReadOnlySpan<byte> content)
    {
        fixed (byte* start = content)
        {
            var done = 0;
            while (done < content.Length)
            {
                var count = Write(file, start + done, (nuint)(content.Length - done));
                if (count < 0 && Marshal.GetLastPInvokeError() == Eintr) continue;
                if (count <= 0) throw Refusal();
                done += (int)count;
            }
        }
    }
}
