using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Somora.Core.Platform.Windows;

[SupportedOSPlatform("windows")]
internal sealed unsafe class WindowsScreen : IScreenSystem
{
    /// <summary>To ask about a process, also one with more rights than ours.</summary>
    private const uint QueryLimited = 0x1000;

    public PersonInput Person { get; } = new()
    {
        Idle = Idle,
        Front = () => Focus()?.Pid,
        TopWindow = TopWindow,
        LetGo = LetGo,
        Focus = Focus,
        Clicked = Clicks.Since,
        IsLocked = IsLocked,
        IsAsked = IsAsked,
    };

    /// <summary>Since the last input of this session. What programs send counts like the person's
    /// own, Cua's in front among it: the next hand then waits a little longer.</summary>
    private static double Idle()
    {
        Clicks.Listen();
        var last = new User.LastInput { Size = (uint)sizeof(User.LastInput) };
        if (!User.GetLastInputInfo(ref last)) return 0;
        // Both count milliseconds in 32 bits and start over after 49 days. An input a moment
        // after the clock is one of now.
        var ago = unchecked(User.GetTickCount() - last.Tick);
        return ago > uint.MaxValue - 10_000 ? 0 : ago / 1000.0;
    }

    private static PersonFocus? Focus()
    {
        var window = User.GetForegroundWindow();
        if (window == 0 || User.GetWindowThreadProcessId(window, out var pid) == 0) return null;
        return new PersonFocus((int)pid, window);
    }

    private static long? TopWindow(double x, double y)
    {
        // In real pixels, as Cua counts, whatever each screen's scale is.
        var before = User.SetThreadDpiAwarenessContext(-4);
        try
        {
            var window = User.WindowFromPoint(new User.Point { X = (int)Math.Floor(x), Y = (int)Math.Floor(y) });
            return window == 0 ? null : User.GetAncestor(window, 2);
        }
        finally { if (before != 0) User.SetThreadDpiAwarenessContext(before); }
    }

    private static void LetGo()
    {
        var inputs = stackalloc User.Input[11];
        var count = 0u;
        // Left, right and middle button.
        foreach (var (key, up) in (ReadOnlySpan<(int, uint)>)[(0x01, 0x0004), (0x02, 0x0010), (0x04, 0x0040)])
        {
            if (User.GetAsyncKeyState(key) < 0) inputs[count++] = new User.Input { Kind = 0, MouseFlags = up };
        }
        // Shift, Ctrl and Alt on both sides, and both Windows keys; the right ones and the
        // Windows keys are "extended".
        foreach (var (key, extended) in (ReadOnlySpan<(ushort, uint)>)[(0xA0, 0), (0xA1, 0), (0xA2, 0), (0xA3, 1), (0xA4, 0), (0xA5, 1), (0x5B, 1), (0x5C, 1)])
        {
            if (User.GetAsyncKeyState(key) < 0) inputs[count++] = new User.Input { Kind = 1, Key = key, KeyFlags = 2 | extended };
        }
        if (count > 0) User.SendInput(count, inputs, sizeof(User.Input));
    }

    private static bool IsLocked()
    {
        // WTSSessionInfoEx of the session this runs in: level, then id, state and flags.
        if (!User.QuerySession(0, uint.MaxValue, 25, out var about, out var size)) return false;
        try { return size >= 20 && *(uint*)about == 1 && ((int*)about)[4] == 0; }
        finally { User.FreeSession(about); }
    }

    /// <summary>User Account Control and Ctrl+Alt+Del come on a desktop of their own, which only
    /// the system may open.</summary>
    private static bool IsAsked()
    {
        var desktop = User.OpenInputDesktop(0, false, 0x0001);
        if (desktop == 0) return Marshal.GetLastPInvokeError() == 5;
        try
        {
            var name = stackalloc char[64];
            return User.GetUserObjectInformation(desktop, 2, name, 128, out _) && !new string(name).Equals("Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { User.CloseDesktop(desktop); }
    }

    public ScreenProgram? Program(int pid)
    {
        if (pid <= 0) return null;
        using var process = Kernel.OpenProcess(QueryLimited, false, (uint)pid);
        if (process.IsInvalid) return null;
        var path = stackalloc char[32768];
        var length = 32768u;
        if (!User.ProgramOf(process, 0, path, ref length) || length == 0) return null;
        var about = stackalloc nint[6];
        var parent = User.AboutProcess(process, 0, about, (uint)(6 * sizeof(nint)), 0) == 0 ? (int)about[5] : 0;
        return new ScreenProgram(new string(path, 0, (int)length), parent);
    }

    public bool IsOutOfReach(int pid)
    {
        using var process = Kernel.OpenProcess(QueryLimited, false, (uint)pid);
        // Gone, or of someone with more rights.
        if (process.IsInvalid) return Marshal.GetLastPInvokeError() == 5;
        if (!User.OpenProcessToken(process, 0x0008, out var token)) return Marshal.GetLastPInvokeError() == 5;
        using (token)
        {
            return Level(token) is { } theirs && ownLevel.Value is { } ours && theirs > ours;
        }
    }

    private static readonly Lazy<uint?> ownLevel = new(() =>
    {
        using var own = Kernel.OpenProcess(QueryLimited, false, (uint)Environment.ProcessId);
        if (own.IsInvalid || !User.OpenProcessToken(own, 0x0008, out var token)) return null;
        using (token) return Level(token);
    });

    /// <summary>The integrity level: 0x2000 for a usual program, 0x3000 for one that runs as
    /// administrator.</summary>
    private static uint? Level(KernelHandle token)
    {
        // TokenIntegrityLevel: a pointer to an SID, which lies in the same memory.
        var about = stackalloc nint[16];
        if (!User.GetTokenInformation(token, 25, about, (uint)(16 * sizeof(nint)), out _)) return null;
        var sid = (byte*)about[0];
        // Revision, how many numbers, six bytes of whose they are, the numbers.
        return sid[1] == 0 ? null : ((uint*)(sid + 8))[sid[1] - 1];
    }

    public string? Opener(string target)
    {
        string kind;
        if (ScreenRules.IsWebAddress(target)) kind = new Uri(target).Scheme;
        else if (Directory.Exists(target)) return "explorer.exe";
        else
        {
            kind = Path.GetExtension(target);
            // What they point to is opened by the shell itself.
            if (kind.Equals(".lnk", StringComparison.OrdinalIgnoreCase) || kind.Equals(".url", StringComparison.OrdinalIgnoreCase)) return "explorer.exe";
            if (kind.Length < 2) return null;
        }
        // The program, or for an app from the Store its id. Not the "Open with" window, which
        // Windows names for what nothing opens.
        if (Association(2, kind) is { } program)
        {
            // Programs and scripts open themselves.
            if (program.StartsWith("%1", StringComparison.Ordinal) || program.StartsWith("\"%1", StringComparison.Ordinal)) return target;
            if (!ScreenProgram.NameOf(program).Equals("OpenWith", StringComparison.OrdinalIgnoreCase)) return program;
        }
        return Association(21, kind);
    }

    /// <param name="what">2: the program (ASSOCSTR_EXECUTABLE); 21: the id of an app
    /// (ASSOCSTR_APPID).</param>
    private static string? Association(int what, string kind)
    {
        var into = stackalloc char[2048];
        var size = 2048u;
        // 0x400: only what is set for this very kind, not what stands for unknown ones.
        return User.AssociationOf(0x400, what, kind, null, into, ref size) == 0 && new string(into) is { Length: > 0 } found ? found : null;
    }

    // MARK: Pictures

    private static readonly Lazy<bool> hasPictures = new(() => User.StartGdi(out _, new User.GdiStart { Version = 1 }, 0) == 0);
    private static readonly Guid jpegEncoder = new("557CF401-1A04-11D3-9A73-0000F81EF32E");
    private static readonly Guid quality = new("1D5BE4B5-FA4A-452D-9CDD-5DB35105E7EB");

    public byte[]? Jpeg(byte[] picture)
    {
        if (!hasPictures.Value) return null;
        nint from = 0, to = 0, bitmap = 0;
        try
        {
            fixed (byte* data = picture) from = User.MemoryStream(data, (uint)picture.Length);
            to = User.MemoryStream(null, 0);
            if (from == 0 || to == 0 || User.BitmapFrom(from, out bitmap) != 0) return null;
            // One number of 32 bits (EncoderParameterValueTypeLong).
            var level = 85u;
            if (User.SaveBitmap(bitmap, to, jpegEncoder, new User.GdiQuality { Count = 1, Which = quality, Values = 1, Kind = 4, Value = (nint)(&level) }) != 0) return null;
            // IStream: Read is the fourth of its calls, Seek the sixth.
            var calls = *(void***)to;
            var seek = (delegate* unmanaged[Stdcall]<nint, long, uint, ulong*, int>)calls[5];
            ulong length;
            if (seek(to, 0, 2, &length) != 0 || length is 0 or > int.MaxValue || seek(to, 0, 0, null) != 0) return null;
            var made = new byte[length];
            uint read;
            fixed (byte* into = made)
            {
                if (((delegate* unmanaged[Stdcall]<nint, void*, uint, uint*, int>)calls[3])(to, into, (uint)length, &read) != 0) return null;
            }
            return read == length ? made : null;
        }
        finally
        {
            if (bitmap != 0) _ = User.DropBitmap(bitmap);
            if (from != 0) Marshal.Release(from);
            if (to != 0) Marshal.Release(to);
        }
    }

    // MARK: Clicks

    /// <summary>When the person last pressed a button of a mouse or touchpad. Windows tells each
    /// device's presses to a window of ours that nobody sees; those a program sends have no
    /// device. Only presses are looked at, never keys, and only once agents use the screen.</summary>
    private static class Clicks
    {
        private static int isListening;
        private static long last;

        public static double Since() => Volatile.Read(ref last) is var at and not 0 ? Stopwatch.GetElapsedTime(at).TotalSeconds : double.PositiveInfinity;

        public static void Listen()
        {
            if (Interlocked.Exchange(ref isListening, 1) == 0) new Thread(Loop) { IsBackground = true, Name = "clicks" }.Start();
        }

        private static void Loop()
        {
            const string className = "somora-clicks";
            var instance = User.GetModuleHandle(null);
            fixed (char* name = className)
            {
                var about = new User.WindowClass { Size = (uint)sizeof(User.WindowClass), Procedure = &Receive, Instance = instance, ClassName = name };
                if (User.RegisterClass(&about) == 0) return;
            }
            // -3: a window only for messages.
            var window = User.CreateWindow(0, className, null, 0, 0, 0, 0, 0, -3, 0, instance, 0);
            if (window == 0) return;
            // Mice, also while another program is in front (RIDEV_INPUTSINK).
            var device = new User.RawDevice { Page = 1, Usage = 2, Flags = 0x100, Target = window };
            if (!User.RegisterRawInputDevices(&device, 1, (uint)sizeof(User.RawDevice))) return;
            while (User.GetMessage(out var message, 0, 0, 0) > 0) User.DispatchMessage(message);
        }

        [UnmanagedCallersOnly(CallConvs = [typeof(System.Runtime.CompilerServices.CallConvStdcall)])]
        private static nint Receive(nint window, uint message, nuint w, nint l)
        {
            // WM_INPUT
            if (message == 0x00FF)
            {
                User.RawMouse mouse;
                var size = (uint)sizeof(User.RawMouse);
                // 0x0001, 0x0004, 0x0010, 0x0040, 0x0100: a button went down.
                if (User.GetRawInputData(l, 0x10000003, &mouse, ref size, 24) is not uint.MaxValue && mouse is { Kind: 0, Device: not 0 } && (mouse.ButtonFlags & 0x0155) != 0) Volatile.Write(ref last, Stopwatch.GetTimestamp());
            }
            return User.DefaultProcedure(window, message, w, l);
        }
    }
}
