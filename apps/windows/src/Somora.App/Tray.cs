using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;

namespace Somora.App;

/// <summary>The symbol in the tray. WinUI has none, so this is Windows' own, with a hidden
/// window that gets its messages. What it says is in <see cref="TrayMenu"/>.</summary>
internal sealed unsafe partial class Tray : IDisposable
{
    private const uint Message = 0x8001; // WM_APP + 1
    private const int ContextMenu = 0x7B, Select = 0x400, KeySelect = 0x401;

    private static Tray? current;

    private readonly Func<IReadOnlyList<TrayEntry>> entries;
    private readonly Action open;
    /// <summary>The stop shortcut was pressed.</summary>
    public Action OnStopKey { get; set; } = () => { };
    /// <summary>Gets messages as long as the app runs.</summary>
    public nint Window => window;
    private readonly DispatcherQueue queue = DispatcherQueue.GetForCurrentThread();
    private readonly uint taskbarMade = RegisterWindowMessage("TaskbarCreated");
    private readonly nint window;
    private readonly Dictionary<TrayLook, nint> icons = [];
    private (TrayLook Look, string Tip) shown = (TrayLook.Offline, "somora");
    private bool isAdded;
    private bool isOpen;

    /// <param name="entries">The menu, asked for each time it opens.</param>
    /// <param name="open">A click on the symbol.</param>
    public Tray(Func<IReadOnlyList<TrayEntry>> entries, Action open)
    {
        this.entries = entries;
        this.open = open;
        current = this;
        foreach (var look in Enum.GetValues<TrayLook>()) icons[look] = Icon(look);
        var module = GetModuleHandle(null);
        fixed (char* name = "somora-tray")
        {
            var kind = new WindowClass { Size = (uint)sizeof(WindowClass), Procedure = &Handle, Instance = module, Name = name };
            RegisterClassEx(&kind);
        }
        // Hidden, but not for messages only: those are not told when the taskbar starts anew.
        window = CreateWindowEx(0, "somora-tray", "somora", 0, 0, 0, 0, 0, 0, 0, module, 0);
        if (window == 0) Log.Write($"no window for the tray: {Marshal.GetLastPInvokeError()}");
        Add();
    }

    public void Show((TrayLook Look, string Tip) next)
    {
        if (next == shown) return;
        shown = next;
        if (isAdded) Notify(1); // NIM_MODIFY
        else Add();
    }

    public void Dispose()
    {
        if (isAdded) Notify(2); // NIM_DELETE
        isAdded = false;
        current = null;
        DestroyWindow(window);
        foreach (var icon in icons.Values) DestroyIcon(icon);
    }

    private static nint Icon(TrayLook look)
    {
        var size = GetSystemMetricsForDpi(49, GetDpiForSystem()); // SM_CXSMICON
        var path = System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", $"tray-{look.ToString().ToLowerInvariant()}.ico");
        var icon = LoadImage(0, path, 1, size, size, 0x10); // IMAGE_ICON, LR_LOADFROMFILE
        if (icon == 0) Log.Write($"no icon for the tray: {Marshal.GetLastPInvokeError()}");
        return icon;
    }

    private void Add()
    {
        isAdded = Notify(0); // NIM_ADD
        if (isAdded) Notify(4); // NIM_SETVERSION
        else Log.Write("the tray did not take the icon");
    }

    private bool Notify(uint what)
    {
        var data = new IconData
        {
            Size = (uint)sizeof(IconData),
            Window = window,
            Id = 1,
            Flags = 0x1 | 0x2 | 0x4 | 0x80, // NIF_MESSAGE, NIF_ICON, NIF_TIP, NIF_SHOWTIP
            Message = Message,
            Icon = icons[shown.Look],
            Version = 4, // NOTIFYICON_VERSION_4
        };
        shown.Tip.AsSpan(0, Math.Min(shown.Tip.Length, 127)).CopyTo(new Span<char>(data.Tip, 128));
        return ShellNotifyIcon(what, &data);
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    private static nint Handle(nint window, uint message, nint w, nint l)
    {
        // Nothing may be thrown through Windows.
        try { if (current is { } tray && tray.Takes(message, w, l)) return 0; }
        catch (Exception e) { Log.Write($"tray: {e}"); }
        return DefWindowProc(window, message, w, l);
    }

    private bool Takes(uint message, nint w, nint l)
    {
        if (message == taskbarMade) Add();
        if (message == StopKey.Message)
        {
            queue.TryEnqueue(() => OnStopKey());
            return true;
        }
        if (message != Message) return false;
        switch ((int)(l & 0xFFFF))
        {
            case Select or KeySelect:
                queue.TryEnqueue(() => open());
                break;
            case ContextMenu:
                Open((short)(w & 0xFFFF), (short)((w >> 16) & 0xFFFF));
                break;
        }
        return true;
    }

    private void Open(int x, int y)
    {
        if (isOpen) return;
        isOpen = true;
        var actions = new List<Action>();
        var menu = Make(entries(), actions);
        try
        {
            // Without these two the menu stays when the person clicks elsewhere.
            SetForegroundWindow(window);
            var chosen = TrackPopupMenuEx(menu, 0x100 | 0x2, x, y, window, 0); // TPM_RETURNCMD, TPM_RIGHTBUTTON
            PostMessage(window, 0, 0, 0);
            if (chosen > 0 && chosen <= actions.Count) queue.TryEnqueue(() => actions[chosen - 1]());
        }
        finally
        {
            DestroyMenu(menu);
            isOpen = false;
        }
    }

    /// <summary>A menu's number for each entry is its place in the actions, from 1.</summary>
    private static nint Make(IReadOnlyList<TrayEntry> entries, List<Action> actions)
    {
        var menu = CreatePopupMenu();
        foreach (var entry in entries)
        {
            if (entry == TrayEntry.Line)
            {
                AppendMenu(menu, 0x800, 0, null); // MF_SEPARATOR
                continue;
            }
            // "&" underlines the next letter, and a tab begins the right column.
            var text = entry.Text.Replace('\t', ' ').Replace("&", "&&", StringComparison.Ordinal) + (entry.Badge is null ? "" : $"\t{entry.Badge}");
            if (entry.Entries is not null) AppendMenu(menu, 0x10, (nuint)Make(entry.Entries, actions), text); // MF_POPUP
            else if (entry.Action is null) AppendMenu(menu, 0x1 | (entry.IsOn ? 0x8u : 0), 0, text); // MF_GRAYED
            else
            {
                actions.Add(entry.Action);
                AppendMenu(menu, entry.IsOn ? 0x8u : 0, (nuint)actions.Count, text); // MF_CHECKED
            }
        }
        return menu;
    }

    // Windows

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowClass
    {
        public uint Size, Style;
        public delegate* unmanaged[Stdcall]<nint, uint, nint, nint, nint> Procedure;
        public int ClassExtra, WindowExtra;
        public nint Instance, Icon, Cursor, Background;
        public char* MenuName, Name;
        public nint SmallIcon;
    }

    /// <summary>NOTIFYICONDATAW</summary>
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct IconData
    {
        public uint Size;
        public nint Window;
        public uint Id, Flags, Message;
        public nint Icon;
        public fixed char Tip[128];
        public uint State, StateMask;
        public fixed char Info[256];
        public uint Version;
        public fixed char InfoTitle[64];
        public uint InfoFlags;
        public Guid Item;
        public nint BalloonIcon;
    }

    [LibraryImport("shell32.dll", EntryPoint = "Shell_NotifyIconW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ShellNotifyIcon(uint what, IconData* data);
    [LibraryImport("kernel32.dll", EntryPoint = "GetModuleHandleW", StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint GetModuleHandle(string? name);
    [LibraryImport("user32.dll", EntryPoint = "RegisterClassExW")]
    private static partial ushort RegisterClassEx(WindowClass* kind);
    [LibraryImport("user32.dll", EntryPoint = "CreateWindowExW", StringMarshalling = StringMarshalling.Utf16, SetLastError = true)]
    private static partial nint CreateWindowEx(uint extra, string kind, string name, uint style, int x, int y, int width, int height, nint parent, nint menu, nint instance, nint more);
    [LibraryImport("user32.dll", EntryPoint = "DefWindowProcW")]
    private static partial nint DefWindowProc(nint window, uint message, nint w, nint l);
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DestroyWindow(nint window);
    [LibraryImport("user32.dll", EntryPoint = "RegisterWindowMessageW", StringMarshalling = StringMarshalling.Utf16)]
    private static partial uint RegisterWindowMessage(string name);
    [LibraryImport("user32.dll", EntryPoint = "PostMessageW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool PostMessage(nint window, uint message, nint w, nint l);
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetForegroundWindow(nint window);
    [LibraryImport("user32.dll")]
    private static partial uint GetDpiForSystem();
    [LibraryImport("user32.dll")]
    private static partial int GetSystemMetricsForDpi(int index, uint dpi);
    [LibraryImport("user32.dll", EntryPoint = "LoadImageW", StringMarshalling = StringMarshalling.Utf16, SetLastError = true)]
    private static partial nint LoadImage(nint instance, string name, uint type, int width, int height, uint flags);
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DestroyIcon(nint icon);
    [LibraryImport("user32.dll")]
    private static partial nint CreatePopupMenu();
    [LibraryImport("user32.dll", EntryPoint = "AppendMenuW", StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool AppendMenu(nint menu, uint flags, nuint id, string? text);
    [LibraryImport("user32.dll")]
    private static partial int TrackPopupMenuEx(nint menu, uint flags, int x, int y, nint window, nint more);
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DestroyMenu(nint menu);
}
