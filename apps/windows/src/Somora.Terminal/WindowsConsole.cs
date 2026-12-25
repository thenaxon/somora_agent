using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;

namespace Somora.Terminal;

/// <summary>What SetConsoleMode takes.</summary>
internal static class ConsoleModes
{
    // Input
    private const uint ProcessedInput = 0x1, LineInput = 0x2, EchoInput = 0x4, WindowInput = 0x8, MouseInput = 0x10, VirtualTerminalInput = 0x200;
    // Output
    private const uint ProcessedOutput = 0x1, WrapAtEnd = 0x2, VirtualTerminalProcessing = 0x4, NoReturnWithNewLine = 0x8;

    /// <summary>Raw input and output. Marking with the mouse stays as the person has it.</summary>
    public static (uint Input, uint Output) Raw(uint input, uint output) => (
        (input & ~(ProcessedInput | LineInput | EchoInput | MouseInput)) | WindowInput | VirtualTerminalInput,
        output | ProcessedOutput | WrapAtEnd | VirtualTerminalProcessing | NoReturnWithNewLine);
}

/// <summary>The console of this process: a tab of Windows Terminal, or a window of its own.</summary>
[SupportedOSPlatform("windows")]
internal sealed unsafe partial class WindowsConsole : ITerminal
{
    private const ushort KeyEvent = 0x1, WindowBufferSizeEvent = 0x4;
    private const uint Signaled = 0, TimedOut = 0x102;

    /// <summary>INPUT_RECORD, as far as it is used.</summary>
    [StructLayout(LayoutKind.Explicit, Size = 20)]
    private struct InputRecord
    {
        [FieldOffset(0)] public ushort Kind;
        [FieldOffset(4)] public int IsDown;
        [FieldOffset(8)] public ushort Repeat;
        [FieldOffset(10)] public ushort Code;
        [FieldOffset(14)] public ushort Letter;
        [FieldOffset(16)] public uint Held;
    }

    /// <summary>CONSOLE_SCREEN_BUFFER_INFO.</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct ScreenInfo
    {
        public short Cols, Rows, CursorX, CursorY;
        public ushort Attributes;
        public short Left, Top, Right, Bottom, MaxCols, MaxRows;
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial nint GetStdHandle(int which);
    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetConsoleMode(nint console, out uint mode);
    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetConsoleMode(nint console, uint mode);
    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetConsoleScreenBufferInfo(nint console, out ScreenInfo info);
    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ReadConsoleInputW(nint console, InputRecord* records, uint count, out uint read);
    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool WriteConsoleW(nint console, char* text, uint count, out uint written, nint reserved);
    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial uint WaitForSingleObject(nint handle, uint milliseconds);

    private readonly nint input = GetStdHandle(-10), output = GetStdHandle(-11);
    private readonly uint inputBefore, outputBefore;
    /// <summary>Remembers half a sign at the end of what came from the server.</summary>
    private readonly Decoder decoder = Encoding.UTF8.GetDecoder();
    private Thread? reader;
    private volatile bool isOver;

    /// <summary>Throws when there is no console.</summary>
    public WindowsConsole(bool canGrow)
    {
        CanGrow = canGrow;
        if (!GetConsoleMode(input, out inputBefore) || !GetConsoleMode(output, out outputBefore)) throw new Win32Exception();
    }

    /// <summary>Only in a window of its own: a tab shares its window with others, and whether
    /// Windows Terminal obeys is not certain (PORTING.md).</summary>
    public bool CanGrow { get; }

    /// <summary>The part that shows, not the buffer, which also holds what scrolled away.</summary>
    public (int Cols, int Rows) Size => GetConsoleScreenBufferInfo(output, out var info) ? (info.Right - info.Left + 1, info.Bottom - info.Top + 1) : (0, 0);

    public void Start(Action<byte[]> keys, Action resized, Action ended)
    {
        var (rawInput, rawOutput) = ConsoleModes.Raw(inputBefore, outputBefore);
        if (!SetConsoleMode(output, rawOutput) || !SetConsoleMode(input, rawInput))
        {
            var problem = new Win32Exception();
            SetConsoleMode(output, outputBefore);
            throw problem;
        }
        reader = new Thread(() => Read(keys, resized, ended)) { IsBackground = true, Name = "keys" };
        reader.Start();
    }

    private void Read(Action<byte[]> keys, Action resized, Action ended)
    {
        var typed = new KeyReader();
        var records = stackalloc InputRecord[256];
        var found = new List<KeyRecord>();
        while (!isOver)
        {
            var state = WaitForSingleObject(input, 250);
            if (state == TimedOut)
            {
                // A window of its own that only changes its height says nothing.
                resized();
                continue;
            }
            if (state != Signaled || !ReadConsoleInputW(input, records, 256, out var count))
            {
                ended();
                return;
            }
            found.Clear();
            var isResized = false;
            for (var i = 0; i < count; i++)
            {
                ref var record = ref records[i];
                if (record.Kind == KeyEvent) found.Add(new(record.IsDown != 0, record.Repeat, record.Code, (char)record.Letter, record.Held));
                else if (record.Kind == WindowBufferSizeEvent) isResized = true;
            }
            if (isResized) resized();
            var bytes = typed.Take(CollectionsMarshal.AsSpan(found));
            if (bytes.Length > 0) keys(bytes);
        }
    }

    public void Write(ReadOnlySpan<byte> data)
    {
        // As text, so that the console's code page does not matter.
        var text = new char[Encoding.UTF8.GetMaxCharCount(data.Length)];
        var length = decoder.GetChars(data, text, flush: false);
        fixed (char* start = text)
        {
            for (var done = 0; done < length;)
            {
                // Older consoles take 64 KB at once.
                var count = Math.Min(length - done, 8192);
                if (count > 1 && char.IsHighSurrogate(text[done + count - 1])) count--;
                if (!WriteConsoleW(output, start + done, (uint)count, out var written, 0) || written == 0) return;
                done += (int)written;
            }
        }
    }

    public void Restore()
    {
        isOver = true;
        // It must not take the keys of whatever comes after this.
        reader?.Join(1000);
        SetConsoleMode(input, inputBefore);
        SetConsoleMode(output, outputBefore);
    }
}
