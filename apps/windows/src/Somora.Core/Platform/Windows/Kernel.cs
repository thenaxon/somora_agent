using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Somora.Core.Platform.Windows;

/// <summary>Any handle that CloseHandle ends.</summary>
[SupportedOSPlatform("windows")]
internal sealed class KernelHandle : SafeHandleZeroOrMinusOneIsInvalid
{
    public KernelHandle() : base(ownsHandle: true) { }
    public KernelHandle(nint handle) : base(ownsHandle: true) => SetHandle(handle);
    protected override bool ReleaseHandle() => Kernel.CloseHandle(handle);
}

/// <summary>The system calls .NET has no way for. The layouts are those of 64-bit Windows.</summary>
[SupportedOSPlatform("windows")]
internal static unsafe partial class Kernel
{
    private const string Name = "kernel32.dll";

    // Files

    public const uint GenericRead = 0x80000000, GenericWrite = 0x40000000, ReadAttributes = 0x80, ListFolder = 0x1;
    /// <summary>FILE_GENERIC_WRITE without FILE_WRITE_DATA: Windows itself then puts every
    /// write at the end. With FILE_READ_ATTRIBUTES, which programs ask their output for.</summary>
    public const uint AppendOnly = 0x120116 & ~0x2u | ReadAttributes;
    public const uint ShareAll = 0x7;
    public const uint CreateNew = 1, OpenExisting = 3, OpenAlways = 4;
    /// <summary>Needed to open a folder.</summary>
    public const uint BackupSemantics = 0x02000000;
    /// <summary>The link itself, not what it leads to.</summary>
    public const uint OpenLink = 0x00200000;
    public const uint IsReadOnly = 0x1, IsFolder = 0x10, IsNormal = 0x80, IsReparsePoint = 0x400, NoAttributes = 0xFFFFFFFF;
    public const uint SymbolicLink = 0xA000000C, Junction = 0xA0000003;

    [StructLayout(LayoutKind.Sequential)]
    public struct SecurityAttributes
    {
        public uint Length;
        public nint Descriptor;
        public int Inherit;
    }

    /// <summary>BY_HANDLE_FILE_INFORMATION; times as two halves.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct FileInformation
    {
        public uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh, Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    /// <summary>WIN32_FIND_DATAW. For a link, the first reserved field says of what kind.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct FoundFile
    {
        public uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh, SizeHigh, SizeLow, Tag, Reserved;
        public fixed char FileName[260];
        public fixed char ShortName[14];
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct AttributeTag
    {
        public uint Attributes, Tag;
    }

    /// <summary>FILE_BASIC_INFO; a time of 0 stays as it is.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct BasicInformation
    {
        public long Created, Accessed, Written, Changed;
        public uint Attributes;
    }

    [LibraryImport(Name, EntryPoint = "CreateFileW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    public static partial SafeFileHandle CreateFile(string path, uint access, uint share, SecurityAttributes* security, uint what, uint flags, nint template);
    [LibraryImport(Name, EntryPoint = "GetFinalPathNameByHandleW", SetLastError = true)]
    public static partial uint GetFinalPathName(SafeFileHandle file, char* path, uint size, uint flags);
    [LibraryImport(Name, EntryPoint = "GetLongPathNameW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    public static partial uint GetLongPathName(string path, char* into, uint size);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool GetFileInformationByHandle(SafeHandle file, out FileInformation about);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool GetFileInformationByHandleEx(SafeHandle file, int kind, void* into, uint size);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool SetFileInformationByHandle(SafeHandle file, int kind, void* from, uint size);
    /// <summary>1: on a disk.</summary>
    [LibraryImport(Name)]
    public static partial uint GetFileType(SafeHandle file);
    [LibraryImport(Name, EntryPoint = "FindFirstFileW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    public static partial nint FindFirstFile(string path, out FoundFile found);
    [LibraryImport(Name)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool FindClose(nint search);
    [LibraryImport(Name, EntryPoint = "GetFileAttributesW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    public static partial uint GetFileAttributes(string path);
    [LibraryImport(Name, EntryPoint = "SetFileAttributesW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool SetFileAttributes(string path, uint attributes);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool WriteFile(SafeHandle file, byte* data, uint count, out uint written, nint overlapped);
    [LibraryImport(Name, EntryPoint = "ReplaceFileW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool ReplaceFile(string old, string made, string? backup, uint flags, nint exclude, nint reserved);
    [LibraryImport(Name, EntryPoint = "MoveFileExW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool MoveFile(string from, string to, uint flags);
    [LibraryImport(Name, EntryPoint = "DeleteFileW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool DeleteFile(string path);
    [LibraryImport(Name, EntryPoint = "CreateDirectoryW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool CreateFolder(string path, nint security);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool CloseHandle(nint handle);

    // Processes

    public const uint Suspended = 0x4, UnicodeEnvironment = 0x400, ExtendedStart = 0x80000, Breakaway = 0x01000000, NoWindow = 0x08000000;
    public const uint UseHandles = 0x100;
    public const nuint HandleList = 0x20002, PseudoConsole = 0x20016;
    public const uint Forever = 0xFFFFFFFF;
    public const uint MayTerminate = 0x1, MayQuery = 0x1000, MayWait = 0x100000;
    /// <summary>The exit code of a program that Control-C ended.</summary>
    public const uint EndedByControlC = 0xC000013A;

    /// <summary>STARTUPINFOEXW</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct StartInformation
    {
        public uint Size;
        public nint Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort Show, MoreSize;
        public nint More, Input, Output, Errors, Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct ProcessInformation
    {
        public nint Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [LibraryImport(Name, EntryPoint = "CreateProcessW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool CreateProcess(string program, char* commandLine, nint processSecurity, nint threadSecurity, [MarshalAs(UnmanagedType.Bool)] bool inherits, uint flags, char* environment, string? folder, StartInformation* start, out ProcessInformation made);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool InitializeProcThreadAttributeList(void* list, uint count, uint flags, ref nuint size);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool UpdateProcThreadAttribute(void* list, uint flags, nuint attribute, void* value, nuint size, nint before, nint returned);
    [LibraryImport(Name)]
    public static partial void DeleteProcThreadAttributeList(void* list);
    [LibraryImport(Name, SetLastError = true)]
    public static partial uint ResumeThread(nint thread);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool TerminateProcess(KernelHandle process, uint code);
    [LibraryImport(Name, SetLastError = true)]
    public static partial KernelHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherits, uint id);
    [LibraryImport(Name)]
    public static partial nint GetCurrentProcess();
    [LibraryImport(Name, SetLastError = true)]
    public static partial uint WaitForSingleObject(KernelHandle handle, uint milliseconds);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool GetExitCodeProcess(KernelHandle process, out uint code);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool GetProcessTimes(KernelHandle process, out long created, out long ended, out long kernel, out long user);

    // Job objects: a process with all it starts

    [LibraryImport(Name, EntryPoint = "CreateJobObjectW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    public static partial KernelHandle CreateJob(nint security, string? name);
    [LibraryImport(Name, EntryPoint = "OpenJobObjectW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    public static partial KernelHandle OpenJob(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherits, string name);
    [LibraryImport(Name, EntryPoint = "AssignProcessToJobObject", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool AssignToJob(KernelHandle job, nint process);
    [LibraryImport(Name, EntryPoint = "TerminateJobObject", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool TerminateJob(KernelHandle job, uint code);
    [LibraryImport(Name, EntryPoint = "SetInformationJobObject", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetJob(KernelHandle job, int kind, void* from, uint size);
    [LibraryImport(Name, EntryPoint = "QueryInformationJobObject", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool QueryJob(KernelHandle job, int kind, void* into, uint size, nint returned);

    public const uint MayTerminateJob = 0x8;

    /// <summary>Whatever is in it ends with its last handle.</summary>
    public static bool EndsWithItsHandle(KernelHandle job)
    {
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, 144 bytes; its flags are at 16.
        var limits = stackalloc byte[144];
        new Span<byte>(limits, 144).Clear();
        *(uint*)(limits + 16) = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        return SetJob(job, 9, limits, 144);
    }

    /// <summary>How many processes are in it now; -1 when Windows does not say.</summary>
    public static int CountIn(KernelHandle job)
    {
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, 48 bytes; ActiveProcesses is at 40.
        var about = stackalloc byte[48];
        return QueryJob(job, 1, about, 48, 0) ? *(int*)(about + 40) : -1;
    }

    // Consoles

    [StructLayout(LayoutKind.Sequential)]
    public struct ConsoleSize
    {
        public short Columns, Rows;
    }

    [LibraryImport(Name)]
    public static partial int CreatePseudoConsole(ConsoleSize size, SafeFileHandle input, SafeFileHandle output, uint flags, out nint console);
    [LibraryImport(Name)]
    public static partial int ResizePseudoConsole(nint console, ConsoleSize size);
    [LibraryImport(Name)]
    public static partial void ClosePseudoConsole(nint console);
    [LibraryImport(Name)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool FreeConsole();
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool AttachConsole(uint process);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool SetConsoleCtrlHandler(delegate* unmanaged[Stdcall]<uint, int> handler, [MarshalAs(UnmanagedType.Bool)] bool isAdded);
    [LibraryImport(Name, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool GenerateConsoleCtrlEvent(uint what, uint group);

    // This machine

    [LibraryImport(Name, SetLastError = true)]
    public static partial uint GetSystemFirmwareTable(uint provider, uint table, byte* into, uint size);

    /// <summary>The last problem as a refusal.</summary>
    public static FileSystemRefusal Refusal() => Refusal(Marshal.GetLastPInvokeError());

    public static FileSystemRefusal Refusal(int number)
    {
        var (code, text) = WindowsPaths.Problem(number);
        return new(code, text ?? Marshal.GetPInvokeErrorMessage(number));
    }
}
