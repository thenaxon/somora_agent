using System.Globalization;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Threading.Channels;
using Microsoft.Win32.SafeHandles;

namespace Somora.Core.Platform.Windows;

/// <summary>Starts programs, with nothing of the app's own files and lines going along.</summary>
[SupportedOSPlatform("windows")]
internal static unsafe class Launch
{
    /// <summary>Nobody sees a window, but the program has a console, as it expects.</summary>
    public const uint Hidden = Kernel.NoWindow;

    /// <param name="environment">Null: the app's own.</param>
    /// <param name="files">Input, output, errors; or none. Each a different one.</param>
    /// <param name="console">A pseudoconsole, or 0.</param>
    /// <param name="job">Holds it and all it starts, from its first moment.</param>
    public static (KernelHandle Process, int Id) Start(string program, IReadOnlyList<string> arguments, string? folder, IReadOnlyDictionary<string, string>? environment, SafeFileHandle[] files, nint console, KernelHandle? job, uint flags)
    {
        var line = CommandLine.Of(program, arguments);
        if (line.Length >= CommandLine.Longest) throw new DeviceFailure("E2BIG", "The command is too long for Windows, which takes about 32,000 characters. Put it in a file and run that.");
        nuint size = 0;
        Kernel.InitializeProcThreadAttributeList(null, 1, 0, ref size);
        var attributes = NativeMemory.Alloc(size);
        var isMade = false;
        var held = 0;
        try
        {
            if (!Kernel.InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw Problem(program);
            isMade = true;
            var start = new Kernel.StartInformation { Size = (uint)sizeof(Kernel.StartInformation), Attributes = (nint)attributes };
            var handles = stackalloc nint[3];
            foreach (var file in files)
            {
                var isHeld = false;
                file.DangerousAddRef(ref isHeld);
                handles[held++] = file.DangerousGetHandle();
            }
            // Also without files: in a pseudoconsole it would otherwise take the app's.
            if (held > 0 || console != 0) start.Flags = Kernel.UseHandles;
            if (held > 0)
            {
                (start.Input, start.Output, start.Errors) = (handles[0], handles[1], handles[2]);
                if (!Kernel.UpdateProcThreadAttribute(attributes, 0, Kernel.HandleList, handles, (nuint)(held * sizeof(nint)), 0, 0)) throw Problem(program);
            }
            else if (console != 0 && !Kernel.UpdateProcThreadAttribute(attributes, 0, Kernel.PseudoConsole, (void*)console, (nuint)sizeof(nint), 0, 0)) throw Problem(program);

            Kernel.ProcessInformation made;
            // Written to by Windows, so not the text itself.
            fixed (char* text = (line + "\0").ToCharArray(), block = environment is null ? null : CommandLine.Block(environment))
            {
                if (!Kernel.CreateProcess(program, text, 0, 0, held > 0, flags | Kernel.Suspended | Kernel.UnicodeEnvironment | Kernel.ExtendedStart, block, folder, &start, out made)) throw Problem(program);
            }
            var process = new KernelHandle(made.Process);
            using var thread = new KernelHandle(made.Thread);
            if ((job is null || Kernel.AssignToJob(job, made.Process)) && Kernel.ResumeThread(made.Thread) != uint.MaxValue) return (process, (int)made.ProcessId);
            var problem = Problem(program);
            Kernel.TerminateProcess(process, WindowsProcess.Killed);
            process.Dispose();
            throw problem;
        }
        finally
        {
            for (var i = 0; i < held; i++) files[i].DangerousRelease();
            if (isMade) Kernel.DeleteProcThreadAttributeList(attributes);
            NativeMemory.Free(attributes);
        }
    }

    public static DeviceFailure Problem(string about)
    {
        var refusal = Kernel.Refusal();
        return new(refusal.Code, $"{refusal.Message}: {about}");
    }

    /// <summary>An input that is at its end.</summary>
    public static SafeFileHandle Nothing()
    {
        var security = new Kernel.SecurityAttributes { Length = (uint)sizeof(Kernel.SecurityAttributes), Inherit = 1 };
        var file = Kernel.CreateFile("NUL", Kernel.GenericRead, Kernel.ShareAll, &security, Kernel.OpenExisting, 0, 0);
        return file.IsInvalid ? throw Problem("NUL") : file;
    }

    /// <summary>Sends Control-C to a program and all that share its console. Does not wait.</summary>
    public static void Interrupt(int process)
    {
        try { Start(HelperCommand.Program, [HelperCommand.Interrupt, process.ToString(CultureInfo.InvariantCulture)], null, null, [], 0, null, Hidden).Process.Dispose(); }
        // Then it is only ended the hard way.
        catch (DeviceFailure e) { System.Diagnostics.Trace.TraceWarning($"not asked to end: {e.Message}"); }
    }
}

[SupportedOSPlatform("windows")]
internal sealed class WindowsProcessStarter : IProcessStarter
{
    public IDeviceProcess Start(ProcessPlan plan) => new WindowsProcess(plan);
}

/// <summary>A program in a job object, with pipes or in a pseudoconsole.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsProcess : IDeviceProcess
{
    /// <summary>The exit code of what was ended here: 128 and KILL, as a shell tells it.</summary>
    public const uint Killed = 137;

    private readonly int id;
    private readonly KernelHandle job;
    private readonly Channel<ReadOnlyMemory<byte>> keys = Channel.CreateUnbounded<ReadOnlyMemory<byte>>(new() { SingleReader = true });
    private readonly CancellationTokenSource released = new();
    private readonly TaskCompletionSource<ProcessEnd> end = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Lock gate = new();
    private nint console;
    private bool isReleased;
    private volatile bool isKilled;

    public IReadOnlyList<IProcessOutput> Outputs { get; }
    public Task<ProcessEnd> Exited => end.Task;

    public WindowsProcess(ProcessPlan plan)
    {
        var ours = new List<NamedPipeServerStream>();
        var theirs = new List<SafeFileHandle>();
        var made = Kernel.CreateJob(0, null);
        try
        {
            if (made.IsInvalid) throw Launch.Problem(plan.Program);
            KernelHandle process;
            NamedPipeServerStream Pipe(bool isRead)
            {
                var (here, there) = Pair(isRead);
                ours.Add(here);
                theirs.Add(there);
                return here;
            }
            if (plan.Terminal is { } size)
            {
                var output = Pipe(isRead: true);
                var input = Pipe(isRead: false);
                var problem = Kernel.CreatePseudoConsole(SizeOf(size), theirs[1], theirs[0], 0, out console);
                if (problem != 0) throw new DeviceFailure("failed", $"Windows opened no terminal: {Marshal.GetPInvokeErrorMessage(problem & 0xFFFF)}");
                (process, id) = Launch.Start(plan.Program, plan.Arguments, plan.Folder, plan.Environment, [], console, made, 0);
                Outputs = [new Output(DeviceProtocol.Channel.Output, output, released.Token)];
                _ = Task.Run(() => TypeAll(input));
            }
            else
            {
                theirs.Add(Launch.Nothing());
                var output = Pipe(isRead: true);
                var errors = Pipe(isRead: true);
                (process, id) = Launch.Start(plan.Program, plan.Arguments, plan.Folder, plan.Environment, [.. theirs], 0, made, Launch.Hidden);
                Outputs = [new Output(DeviceProtocol.Channel.Output, output, released.Token), new Output(DeviceProtocol.Channel.Errors, errors, released.Token)];
            }
            job = made;
            new Thread(() => Watch(process), 256 * 1024) { IsBackground = true, Name = "somora process" }.Start();
        }
        catch
        {
            // First our ends: closing the terminal waits until its output is taken.
            foreach (var pipe in ours) pipe.Dispose();
            HangUp();
            made.Dispose();
            throw;
        }
        // The program has them now, and only its end may end what we read.
        finally { foreach (var file in theirs) file.Dispose(); }
    }

    /// <summary>A pipe whose own end can stop waiting, and an end for the program, which has to
    /// be a plain one.</summary>
    /// <param name="isRead">We read, the program writes.</param>
    private static unsafe (NamedPipeServerStream Ours, SafeFileHandle Theirs) Pair(bool isRead)
    {
        var name = $"somora-{Guid.NewGuid():N}";
        var ours = new NamedPipeServerStream(name, isRead ? PipeDirection.In : PipeDirection.Out, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly, DeviceProtocol.Piece, DeviceProtocol.Piece);
        try
        {
            var security = new Kernel.SecurityAttributes { Length = (uint)sizeof(Kernel.SecurityAttributes), Inherit = 1 };
            var theirs = Kernel.CreateFile($@"\\.\pipe\{name}", isRead ? Kernel.GenericWrite | Kernel.ReadAttributes : Kernel.GenericRead, 0, &security, Kernel.OpenExisting, 0, 0);
            if (theirs.IsInvalid) throw Launch.Problem("a pipe");
            // It is there already, so this does not wait.
            ours.WaitForConnection();
            return (ours, theirs);
        }
        catch
        {
            ours.Dispose();
            throw;
        }
    }

    private static Kernel.ConsoleSize SizeOf(TerminalSize size) => new() { Columns = (short)Math.Clamp(size.Cols, 1, short.MaxValue), Rows = (short)Math.Clamp(size.Rows, 1, short.MaxValue) };

    private void Watch(KernelHandle process)
    {
        using (process)
        {
            Kernel.WaitForSingleObject(process, Kernel.Forever);
            Kernel.GetExitCodeProcess(process, out var code);
            end.SetResult(code switch
            {
                Killed when isKilled => new(null, "KILL"),
                Kernel.EndedByControlC => new(null, "INT"),
                _ => new((int)code, null),
            });
        }
        // Its terminal goes with it, as on a Mac. What it still shows is written out first.
        HangUp();
    }

    /// <summary>Takes the terminal away: what still runs in it is told that its window closes.
    /// Waits until its output is taken, or nobody reads any more.</summary>
    private void HangUp()
    {
        nint closing;
        lock (gate) (closing, console) = (console, 0);
        if (closing != 0) Kernel.ClosePseudoConsole(closing);
    }

    private async Task TypeAll(NamedPipeServerStream terminal)
    {
        // Closed only at the very end: without input a terminal ends.
        await using (terminal)
        {
            try { await foreach (var piece in keys.Reader.ReadAllAsync(released.Token).ConfigureAwait(false)) await terminal.WriteAsync(piece, released.Token).ConfigureAwait(false); }
            catch (Exception e) when (e is IOException or OperationCanceledException) { }
        }
    }

    public void Type(ReadOnlyMemory<byte> data) => keys.Writer.TryWrite(data);

    public void Resize(TerminalSize size)
    {
        lock (gate) { if (console != 0) _ = Kernel.ResizePseudoConsole(console, SizeOf(size)); }
    }

    public void Ask()
    {
        bool isTerminal;
        lock (gate) isTerminal = console != 0;
        if (isTerminal) _ = Task.Run(HangUp);
        else if (!Exited.IsCompleted) _ = Task.Run(() => Launch.Interrupt(id));
    }

    public void Kill()
    {
        lock (gate)
        {
            if (isReleased) return;
            isKilled = true;
            Kernel.TerminateJob(job, Killed);
        }
    }

    public void Release()
    {
        lock (gate)
        {
            if (isReleased) return;
            isReleased = true;
            // What was left behind goes on; it is just not held together any more.
            job.Dispose();
        }
        keys.Writer.TryComplete();
        _ = released.CancelAsync();
        _ = Task.Run(HangUp);
    }

    private sealed class Output(byte channel, NamedPipeServerStream pipe, CancellationToken released) : IProcessOutput
    {
        private readonly byte[] piece = new byte[DeviceProtocol.Piece];

        public byte Channel => channel;

        public int Read(Span<byte> buffer)
        {
            try
            {
                var count = pipe.ReadAsync(piece.AsMemory(0, Math.Min(piece.Length, buffer.Length)), released).AsTask().GetAwaiter().GetResult();
                piece.AsSpan(0, count).CopyTo(buffer);
                return count;
            }
            catch (Exception e) when (e is IOException or OperationCanceledException or ObjectDisposedException or InvalidOperationException) { return 0; }
        }

        public void Dispose() => pipe.Dispose();
    }
}

/// <summary>Each command has the helper around it (Background.cs in Somora.Terminal), which
/// writes down how it ended, and stays as long as anything of it is left. Its number
/// stands for all of them.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsBackgroundProcesses : IBackgroundProcesses
{
    public int Start(BackgroundPlan plan)
    {
        if (!File.Exists(HelperCommand.Program)) throw new DeviceFailure("failed", $"{Path.GetFileName(HelperCommand.Program)} is missing beside the somora app.");
        var (program, arguments) = DevicePlatform.Current.Shell.Command(plan.Command);
        try
        {
            using var input = Launch.Nothing();
            using var output = WindowsFileSystem.OpenForWriting(plan.OutFile, mustBeNew: true, isPrivate: true, isInherited: true);
            using var errors = WindowsFileSystem.OpenForWriting(plan.ErrFile, mustBeNew: true, isPrivate: true, isInherited: true);
            int Launched(uint flags)
            {
                var (process, id) = Launch.Start(HelperCommand.Program, [HelperCommand.Background, plan.ExitFile, program, .. arguments], plan.Folder, plan.Environment, [input, output, errors], 0, null, Launch.Hidden | flags);
                process.Dispose();
                return id;
            }
            // When whoever started the app holds it in a job, the command must not end with it.
            try { return Launched(Kernel.Breakaway); }
            catch (DeviceFailure e) when (e.Code == "EACCES") { return Launched(0); }
        }
        catch (FileSystemRefusal e) { throw new DeviceFailure(e.Code, $"{e.Message}: {plan.OutFile}"); }
    }

    public (long Born, bool IsAlive)? Find(int pid)
    {
        using var process = Kernel.OpenProcess(Kernel.MayQuery | Kernel.MayWait, false, (uint)pid);
        // Not this person's, so none of ours; 87: there is none.
        if (process.IsInvalid) return Marshal.GetLastPInvokeError() == 5 ? (-1, true) : null;
        const uint isRunning = 258; // WAIT_TIMEOUT
        return Kernel.GetProcessTimes(process, out var created, out _, out _, out _) ? (created, Kernel.WaitForSingleObject(process, 0) == isRunning) : null;
    }

    public bool GroupLives(int pid) => Find(pid) is { IsAlive: true };

    /// <summary>Windows has one polite way, Control-C, so TERM, INT and HUP are the same.</summary>
    public bool Signal(int pid, string name)
    {
        if (!GroupLives(pid)) return false;
        if (name != "KILL")
        {
            Launch.Interrupt(pid);
            return true;
        }
        using var job = Kernel.OpenJob(Kernel.MayTerminateJob, false, HelperCommand.JobOf(pid));
        if (!job.IsInvalid) return Kernel.TerminateJob(job, WindowsProcess.Killed);
        // Not that far yet: then it has started nothing either.
        using var process = Kernel.OpenProcess(Kernel.MayTerminate, false, (uint)pid);
        return !process.IsInvalid && Kernel.TerminateProcess(process, WindowsProcess.Killed);
    }
}
