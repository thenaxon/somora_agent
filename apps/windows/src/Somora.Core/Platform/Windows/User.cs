using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Somora.Core.Platform.Windows;

/// <summary>The system calls about windows, the person's input and pictures. The layouts are
/// those of 64-bit Windows.</summary>
[SupportedOSPlatform("windows")]
internal static unsafe partial class User
{
    private const string Name = "user32.dll";

    [StructLayout(LayoutKind.Sequential)]
    public struct Point { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct LastInput { public uint Size, Tick; }

    /// <summary>INPUT: a mouse or a key; the mouse's part is the larger.</summary>
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    public struct Input
    {
        [FieldOffset(0)] public uint Kind;
        [FieldOffset(20)] public uint MouseFlags;
        [FieldOffset(8)] public ushort Key;
        [FieldOffset(12)] public uint KeyFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Message
    {
        public nint Window;
        public uint Kind;
        public nuint W;
        public nint L;
        public uint Time;
        public Point At;
        private readonly uint more;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WindowClass
    {
        public uint Size, Style;
        public delegate* unmanaged[Stdcall]<nint, uint, nuint, nint, nint> Procedure;
        public int ClassExtra, WindowExtra;
        public nint Instance, Icon, Cursor, Background, Menu;
        public char* ClassName;
        public nint SmallIcon;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RawDevice
    {
        public ushort Page, Usage;
        public uint Flags;
        public nint Target;
    }

    /// <summary>RAWINPUTHEADER and the RAWMOUSE behind it.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct RawMouse
    {
        public uint Kind, Size;
        public nint Device;
        public nuint W;
        public ushort Flags;
        private readonly ushort gap;
        public ushort ButtonFlags, ButtonData;
        public uint RawButtons;
        public int X, Y;
        public uint Extra;
    }

    [LibraryImport(Name)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool GetLastInputInfo(ref LastInput info);

    [LibraryImport("kernel32.dll")]
    public static partial uint GetTickCount();

    [LibraryImport(Name)]
    public static partial nint GetForegroundWindow();

    [LibraryImport(Name)]
    public static partial uint GetWindowThreadProcessId(nint window, out uint process);

    /// <summary>The point goes in one register, as two numbers of 32 bits.</summary>
    [LibraryImport(Name)]
    public static partial nint WindowFromPoint(Point at);

    [LibraryImport(Name)]
    public static partial nint GetAncestor(nint window, uint which);

    [LibraryImport(Name)]
    public static partial nint SetThreadDpiAwarenessContext(nint context);

    [LibraryImport(Name)]
    public static partial short GetAsyncKeyState(int key);

    [LibraryImport(Name)]
    public static partial uint SendInput(uint count, Input* inputs, int size);

    [LibraryImport(Name, SetLastError = true)]
    public static partial nint OpenInputDesktop(uint flags, [MarshalAs(UnmanagedType.Bool)] bool inherits, uint access);

    [LibraryImport(Name)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool CloseDesktop(nint desktop);

    [LibraryImport(Name, EntryPoint = "GetUserObjectInformationW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool GetUserObjectInformation(nint thing, int what, char* into, uint size, out uint needed);

    [LibraryImport(Name, EntryPoint = "RegisterClassExW")]
    public static partial ushort RegisterClass(WindowClass* about);

    [LibraryImport(Name, EntryPoint = "CreateWindowExW", StringMarshalling = StringMarshalling.Utf16)]
    public static partial nint CreateWindow(uint extended, string className, string? title, uint style, int x, int y, int width, int height, nint parent, nint menu, nint instance, nint parameter);

    [LibraryImport(Name, EntryPoint = "DefWindowProcW")]
    public static partial nint DefaultProcedure(nint window, uint message, nuint w, nint l);

    [LibraryImport(Name, EntryPoint = "GetMessageW")]
    public static partial int GetMessage(out Message message, nint window, uint first, uint last);

    [LibraryImport(Name, EntryPoint = "DispatchMessageW")]
    public static partial nint DispatchMessage(in Message message);

    [LibraryImport(Name)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool RegisterRawInputDevices(RawDevice* devices, uint count, uint size);

    [LibraryImport(Name)]
    public static partial uint GetRawInputData(nint input, uint what, void* into, ref uint size, uint headerSize);

    [LibraryImport("kernel32.dll", EntryPoint = "GetModuleHandleW", StringMarshalling = StringMarshalling.Utf16)]
    public static partial nint GetModuleHandle(string? name);

    [LibraryImport("wtsapi32.dll", EntryPoint = "WTSQuerySessionInformationW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool QuerySession(nint server, uint session, int what, out nint into, out uint size);

    [LibraryImport("wtsapi32.dll", EntryPoint = "WTSFreeMemory")]
    public static partial void FreeSession(nint memory);

    [LibraryImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool ProgramOf(KernelHandle process, uint flags, char* into, ref uint size);

    /// <summary>ProcessBasicInformation: six numbers, the parent is the last.</summary>
    [LibraryImport("ntdll.dll", EntryPoint = "NtQueryInformationProcess")]
    public static partial int AboutProcess(KernelHandle process, int what, void* into, uint size, nint returned);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool OpenProcessToken(KernelHandle process, uint access, out KernelHandle token);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool GetTokenInformation(KernelHandle token, int what, void* into, uint size, out uint needed);

    [LibraryImport("shlwapi.dll", EntryPoint = "AssocQueryStringW", StringMarshalling = StringMarshalling.Utf16)]
    public static partial int AssociationOf(uint flags, int what, string kind, string? verb, char* into, ref uint size);

    // MARK: Pictures (GDI+, a part of Windows)

    [StructLayout(LayoutKind.Sequential)]
    public struct GdiStart
    {
        public uint Version;
        public nint Callback;
        public int SuppressThread, SuppressCodecs;
    }

    /// <summary>EncoderParameters with one parameter.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct GdiQuality
    {
        public nint Count;
        public Guid Which;
        public uint Values, Kind;
        public nint Value;
    }

    [LibraryImport("gdiplus.dll", EntryPoint = "GdiplusStartup")]
    public static partial int StartGdi(out nint token, in GdiStart input, nint output);

    [LibraryImport("gdiplus.dll", EntryPoint = "GdipCreateBitmapFromStream")]
    public static partial int BitmapFrom(nint stream, out nint bitmap);

    [LibraryImport("gdiplus.dll", EntryPoint = "GdipSaveImageToStream")]
    public static partial int SaveBitmap(nint bitmap, nint stream, in Guid encoder, in GdiQuality quality);

    [LibraryImport("gdiplus.dll", EntryPoint = "GdipDisposeImage")]
    public static partial int DropBitmap(nint bitmap);

    [LibraryImport("shlwapi.dll", EntryPoint = "SHCreateMemStream")]
    public static partial nint MemoryStream(byte* data, uint size);
}
