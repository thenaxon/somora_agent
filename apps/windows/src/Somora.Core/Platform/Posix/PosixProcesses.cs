using System.Collections.Concurrent;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Somora.Core.Platform.Posix;

[SupportedOSPlatform("linux")]
internal sealed class PosixShell : IShell
{
    /// <summary>The person's login shell.</summary>
    public static string Program { get; } = Find();

    private static unsafe string Find()
    {
        var person = Libc.PersonOf(Libc.UserId());
        var own = person is null ? "" : Marshal.PtrToStringUTF8(person->Shell) ?? "";
        return own.Length > 0 && Libc.Access(own, 1) == 0 ? own : "/bin/sh";
    }

    public (string, IReadOnlyList<string>) Command(string command) => (Program, ["-l", "-c", command]);
}

/// <summary>What a new process gets as its files.</summary>
[SupportedOSPlatform("linux")]
internal static unsafe class Spawning
{
    public delegate void Files(void* actions);

    /// <summary>Starts a program in a session of its own.</summary>
    public static int Start(IReadOnlyList<string> program, string folder, IReadOnlyDictionary<string, string> environment, Files files)
    {
        // Larger than what glibc keeps in them.
        void* actions = stackalloc long[64], attributes = stackalloc long[128], signals = stackalloc long[32];
        _ = Libc.ActionsInit(actions);
        _ = Libc.AttributesInit(attributes);
        var texts = new List<nint>();
        nint* Texts(IEnumerable<string> from)
        {
            var own = from.Select(Marshal.StringToCoTaskMemUTF8).ToArray();
            texts.AddRange(own);
            var list = (nint*)NativeMemory.AllocZeroed((nuint)own.Length + 1, (nuint)sizeof(nint));
            for (var i = 0; i < own.Length; i++) list[i] = own[i];
            return list;
        }
        nint* argv = null, envp = null;
        try
        {
            files(actions);
            _ = Libc.ActionsFolder(actions, folder);
            // Nothing of the app's own files and lines goes along.
            _ = Libc.ActionsCloseFrom(actions, 3);
            const short setSignalDefault = 0x04, setSignalMask = 0x08, setSession = 0x80;
            _ = Libc.AttributesFlags(attributes, setSession | setSignalDefault | setSignalMask);
            _ = Libc.AllSignals(signals);
            _ = Libc.AttributesDefaultSignals(attributes, signals);
            _ = Libc.NoSignals(signals);
            _ = Libc.AttributesSignalMask(attributes, signals);
            argv = Texts(program);
            envp = Texts(environment.Select(e => $"{e.Key}={e.Value}"));
            var problem = Libc.Spawn(out var pid, program[0], actions, attributes, argv, envp);
            if (problem == 0) return pid;
            var refusal = Libc.Refusal(problem);
            throw new DeviceFailure(refusal.Code, $"{refusal.Message}: {program[0]}");
        }
        finally
        {
            foreach (var text in texts) Marshal.FreeCoTaskMem(text);
            NativeMemory.Free(argv);
            NativeMemory.Free(envp);
            _ = Libc.ActionsDestroy(actions);
            _ = Libc.AttributesDestroy(attributes);
        }
    }

    /// <summary>Waits on a thread of its own until the process has ended and collects it,
    /// or it would stay as a zombie.</summary>
    public static Task<ProcessEnd> Collect(int pid)
    {
        var end = new TaskCompletionSource<ProcessEnd>(TaskCreationOptions.RunContinuationsAsynchronously);
        Run("somora process", () =>
        {
            int found, status;
            do found = Libc.WaitFor(pid, out status, 0); while (found < 0 && Marshal.GetLastPInvokeError() == Libc.Eintr);
            var signal = status & 0x7f;
            end.SetResult(found != pid ? default : signal == 0 ? new((status >> 8) & 0xff, null) : new(null, Name(signal)));
        });
        return end.Task;
    }

    private static string Name(int signal) => Libc.Signals.FirstOrDefault(s => s.Value == signal && s.Key != "CONT").Key ?? signal.ToString(CultureInfo.InvariantCulture);

    public static void Run(string name, Action work) => new Thread(() => work(), 256 * 1024) { IsBackground = true, Name = name }.Start();
}

[SupportedOSPlatform("linux")]
internal sealed unsafe class PosixProcessStarter : IProcessStarter
{
    public IDeviceProcess Start(ProcessPlan plan)
    {
        var ours = new List<(byte Channel, SafeFileHandle File)>();
        var theirs = new List<int>();
        // In a terminal a shell comes first: the leader of a session has
        // to open a terminal itself for it to be its own, or Ctrl-C does
        // nothing. What posix_spawn opens does not count on a Mac; kept, so
        // that both behave the same.
        List<string> program = [plan.Program, .. plan.Arguments];
        try
        {
            Spawning.Files files;
            if (plan.Terminal is { } size)
            {
                var (here, name, there) = OpenTerminal(size);
                ours.Add((DeviceProtocol.Channel.Output, here));
                theirs.Add(there);
                program = ["/bin/sh", "-c", ": <\"$0\"; exec \"$@\"", name, .. program];
                files = actions =>
                {
                    _ = Libc.ActionsOpen(actions, 0, name, Libc.ReadWrite, 0);
                    _ = Libc.ActionsDuplicate(actions, 0, 1);
                    _ = Libc.ActionsDuplicate(actions, 0, 2);
                };
            }
            else
            {
                var ends = stackalloc int[2];
                foreach (var channel in new[] { DeviceProtocol.Channel.Output, DeviceProtocol.Channel.Errors })
                {
                    if (Libc.Pipe(ends, Libc.CloseOnExec) != 0) throw Problem();
                    ours.Add((channel, new SafeFileHandle(ends[0], ownsHandle: true)));
                    theirs.Add(ends[1]);
                }
                files = actions =>
                {
                    _ = Libc.ActionsOpen(actions, 0, "/dev/null", Libc.ReadOnly, 0);
                    _ = Libc.ActionsDuplicate(actions, theirs[0], 1);
                    _ = Libc.ActionsDuplicate(actions, theirs[1], 2);
                };
            }
            var wake = Libc.EventFd(0, Libc.CloseOnExec | Libc.NonBlocking);
            if (wake < 0) throw Problem();
            var waker = new SafeFileHandle(wake, ownsHandle: true);
            try { return new PosixProcess(Spawning.Start(program, plan.Folder, plan.Environment, files), ours, waker, plan.Terminal is null ? null : ours[0].File); }
            catch
            {
                waker.Dispose();
                throw;
            }
        }
        catch
        {
            foreach (var (_, file) in ours) file.Dispose();
            throw;
        }
        finally { foreach (var fd in theirs) _ = Libc.Close(fd); }
    }

    private static DeviceFailure Problem() => Problem(Marshal.GetLastPInvokeError());
    private static DeviceFailure Problem(int number)
    {
        var refusal = Libc.Refusal(number);
        return new DeviceFailure(refusal.Code, refusal.Message);
    }

    private static (SafeFileHandle Here, string Name, int There) OpenTerminal(TerminalSize size)
    {
        var fd = Libc.OpenTerminal(Libc.ReadWrite | Libc.NoTerminal | Libc.CloseOnExec | Libc.NonBlocking);
        if (fd < 0) throw Problem();
        var here = new SafeFileHandle(fd, ownsHandle: true);
        try
        {
            if (Libc.GrantTerminal(fd) != 0 || Libc.UnlockTerminal(fd) != 0) throw Problem();
            var name = stackalloc byte[128];
            if (Libc.TerminalName(fd, name, 128) is not 0 and var problem) throw Problem(problem);
            var path = Marshal.PtrToStringUTF8((nint)name)!;
            // Held until the command has it, or reading would see an end.
            var there = Libc.Open(path, Libc.ReadWrite | Libc.NoTerminal | Libc.CloseOnExec, 0);
            if (there < 0) throw Problem();
            PosixProcess.SetSize(here, size);
            return (here, path, there);
        }
        catch
        {
            here.Dispose();
            throw;
        }
    }
}

[SupportedOSPlatform("linux")]
internal sealed unsafe class PosixProcess : IDeviceProcess
{
    private readonly int pid;
    private readonly SafeFileHandle wake;
    private readonly SafeFileHandle? terminal;
    private readonly BlockingCollection<ReadOnlyMemory<byte>> keys = [];
    private readonly Lock gate = new();
    private bool isTyping;
    private bool isReleased;

    public PosixProcess(int pid, IEnumerable<(byte Channel, SafeFileHandle File)> outputs, SafeFileHandle wake, SafeFileHandle? terminal)
    {
        this.pid = pid;
        this.wake = wake;
        this.terminal = terminal;
        Outputs = [.. outputs.Select(o => new Output(o.Channel, o.File, wake))];
        Exited = Spawning.Collect(pid);
    }

    public IReadOnlyList<IProcessOutput> Outputs { get; }
    public Task<ProcessEnd> Exited { get; }

    public void Type(ReadOnlyMemory<byte> data)
    {
        Held held;
        lock (gate)
        {
            if (terminal is null || isReleased) return;
            keys.Add(data);
            if (isTyping) return;
            // The reader closes the terminal when its last user is gone.
            try { held = new Held(terminal, wake); } catch (ObjectDisposedException) { return; }
            isTyping = true;
        }
        Spawning.Run("somora typing", () =>
        {
            using (held)
            {
                foreach (var piece in keys.GetConsumingEnumerable())
                {
                    if (!held.Write(piece.Span)) return;
                }
            }
        });
    }

    public void Resize(TerminalSize size)
    {
        if (terminal is not null) SetSize(terminal, size);
    }

    public static void SetSize(SafeFileHandle terminal, TerminalSize size)
    {
        var window = new Libc.WindowSize { Rows = (ushort)Math.Clamp(size.Rows, 0, ushort.MaxValue), Cols = (ushort)Math.Clamp(size.Cols, 0, ushort.MaxValue) };
        // Closed meanwhile: there is no terminal left to size.
        try { _ = Libc.Control(terminal, Libc.SetWindowSize, &window); } catch (ObjectDisposedException) { }
    }

    public void Ask()
    {
        _ = Libc.SignalGroup(pid, Libc.Signals["TERM"]);
        // One that was halted would never hear it.
        _ = Libc.SignalGroup(pid, Libc.Signals["CONT"]);
    }

    public void Kill() => _ = Libc.SignalGroup(pid, Libc.Signals["KILL"]);

    public void Release()
    {
        lock (gate)
        {
            if (isReleased) return;
            isReleased = true;
            keys.CompleteAdding();
        }
        // Never read again: it wakes everyone who waits, now and later.
        var one = 1L;
        _ = Libc.Write(wake, (byte*)&one, sizeof(long));
        wake.Dispose();
    }

    /// <summary>Keeps both files open until its thread is done with them: a number
    /// closed under a waiting thread could belong to something else at once.</summary>
    private sealed class Held : IDisposable
    {
        private readonly SafeFileHandle file, wake;

        public Held(SafeFileHandle file, SafeFileHandle wake)
        {
            var isHeld = false;
            file.DangerousAddRef(ref isHeld);
            wake.DangerousAddRef(ref isHeld);
            (this.file, this.wake) = (file, wake);
        }

        /// <summary>False when it was released.</summary>
        public bool Wait(short what)
        {
            var on = stackalloc Libc.Poll[2];
            while (true)
            {
                on[0] = new Libc.Poll { Fd = (int)file.DangerousGetHandle(), Events = what };
                on[1] = new Libc.Poll { Fd = (int)wake.DangerousGetHandle(), Events = Libc.PollIn };
                var count = Libc.Wait(on, 2, -1);
                if (count < 0 && Marshal.GetLastPInvokeError() == Libc.Eintr) continue;
                return count > 0 && on[1].Result == 0;
            }
        }

        public int Read(Span<byte> buffer)
        {
            fixed (byte* start = buffer)
            {
                while (Wait(Libc.PollIn))
                {
                    var count = Libc.Read((int)file.DangerousGetHandle(), start, (nuint)buffer.Length);
                    if (count < 0 && Marshal.GetLastPInvokeError() is Libc.Eintr or Libc.Eagain) continue;
                    // A terminal ends with an error when its last user is gone.
                    return count > 0 ? (int)count : 0;
                }
                return 0;
            }
        }

        public bool Write(ReadOnlySpan<byte> data)
        {
            fixed (byte* start = data)
            {
                var done = 0;
                while (done < data.Length)
                {
                    if (!Wait(Libc.PollOut)) return false;
                    var count = Libc.Write((int)file.DangerousGetHandle(), start + done, (nuint)(data.Length - done));
                    if (count < 0 && Marshal.GetLastPInvokeError() is Libc.Eintr or Libc.Eagain) continue;
                    if (count <= 0) return false;
                    done += (int)count;
                }
                return true;
            }
        }

        public void Dispose()
        {
            file.DangerousRelease();
            wake.DangerousRelease();
        }
    }

    private sealed class Output(byte channel, SafeFileHandle file, SafeFileHandle wake) : IProcessOutput
    {
        private readonly Held held = new(file, wake);

        public byte Channel => channel;
        public int Read(Span<byte> buffer) => held.Read(buffer);

        public void Dispose()
        {
            held.Dispose();
            file.Dispose();
        }
    }
}

[SupportedOSPlatform("linux")]
internal sealed unsafe class PosixBackgroundProcesses : IBackgroundProcesses
{
    public int Start(BackgroundPlan plan)
    {
        // The shell around it writes down how it ended. Asked to stop, it
        // waits for the command, which is asked as well.
        const string around = """trap : TERM INT HUP; "$1" -l -c "$2"; code=$?; echo $code >"$0.part" && mv "$0.part" "$0" """;
        var pid = Spawning.Start(["/bin/sh", "-c", around, plan.ExitFile, PosixShell.Program, plan.Command], plan.Folder, plan.Environment, actions =>
        {
            _ = Libc.ActionsOpen(actions, 0, "/dev/null", Libc.ReadOnly, 0);
            const int flags = Libc.WriteOnly | Libc.Create | Libc.Exclusive | Libc.Append;
            _ = Libc.ActionsOpen(actions, 1, plan.OutFile, flags, 0x180 /* 0600 */);
            _ = Libc.ActionsOpen(actions, 2, plan.ErrFile, flags, 0x180 /* 0600 */);
        });
        _ = Spawning.Collect(pid);
        return pid;
    }

    /// <summary>From /proc/&lt;pid&gt;/stat; what follows the name in brackets, which may hold anything.</summary>
    private static (char State, int Group, long Born)? Read(string pid)
    {
        try
        {
            var text = File.ReadAllText($"/proc/{pid}/stat");
            var fields = text[(text.LastIndexOf(')') + 2)..].Split(' ');
            return (fields[0][0], int.Parse(fields[2], CultureInfo.InvariantCulture), long.Parse(fields[19], CultureInfo.InvariantCulture));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    private static bool IsAlive(char state) => state is not ('Z' or 'X' or 'x');

    public (long Born, bool IsAlive)? Find(int pid) => Read(pid.ToString(CultureInfo.InvariantCulture)) is { } found ? (found.Born, IsAlive(found.State)) : null;

    public bool GroupLives(int pid) => Directory.EnumerateDirectories("/proc").Select(f => Path.GetFileName(f)).Where(n => n.All(char.IsAsciiDigit))
        .Any(n => Read(n) is { } found && found.Group == pid && IsAlive(found.State));

    public bool Signal(int pid, string name) => Libc.SignalGroup(pid, Libc.Signals[name]) == 0;
}
