using System.Diagnostics;
using Somora.Core.Platform;

namespace Somora.Core;

/// <summary>A program running for an agent, in a session of its own: stopping it
/// reaches what it started. Its output is handed on piece by piece; the
/// next piece is read when the last one is on its way.</summary>
public sealed class DeviceCommand
{
    /// <param name="Ended">Why the end of the output was not waited for: `timeout`, or
    /// `held-open` when something left behind still holds it.</param>
    public sealed record Result(int? Code = null, string? Signal = null, bool Truncated = false, string? Ended = null);

    public delegate Task Output(byte channel, ReadOnlyMemory<byte> data);

    /// <summary>Found only when it runs: a machine without a shell says so then.</summary>
    private readonly Func<(string Program, IReadOnlyList<string> Arguments)> program;
    private readonly string folder;
    private readonly long? timeout;
    private readonly long? maxOutput;

    /// <summary>Guards everything below. Never held while output is handed on.</summary>
    private readonly Lock gate = new();
    private readonly TaskCompletionSource<Result> waiting = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly List<ReadOnlyMemory<byte>> early = [];
    private TerminalSize? terminal;
    private IDeviceProcess? process;
    private List<Reader> readers = [];
    private bool isExited;
    private long passed;
    private long passedAtExit;
    private Result result = new();
    private bool isStopped;
    private bool isFinished;

    private DeviceCommand(Func<(string, IReadOnlyList<string>)> program, string folder, TerminalSize? terminal, long? timeout, long? maxOutput)
    {
        this.program = program;
        this.folder = folder;
        this.terminal = terminal;
        this.timeout = timeout;
        this.maxOutput = maxOutput;
    }

    public DeviceCommand(string executable, IReadOnlyList<string> arguments, string folder, TerminalSize? terminal = null, long? timeout = null, long? maxOutput = null)
        : this(() => (executable, arguments), folder, terminal, timeout, maxOutput) { }

    /// <summary>A command as the person would run it: in their login shell.</summary>
    public static DeviceCommand InShell(string command, string folder, TerminalSize? terminal = null, long? timeout = null, long? maxOutput = null) =>
        new(() => DevicePlatform.Current.Shell.Command(command), folder, terminal, timeout, maxOutput);

    public static IReadOnlyDictionary<string, string> Environment(bool terminal)
    {
        var to = new Dictionary<string, string>(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry e in System.Environment.GetEnvironmentVariables()) to[(string)e.Key] = (string?)e.Value ?? "";
        foreach (var name in to.Keys.Where(n => n.StartsWith("XPC_", StringComparison.Ordinal) || n.StartsWith("__CF", StringComparison.Ordinal) || n is "PWD" or "OLDPWD").ToList()) to.Remove(name);
        // Umlauts, but 1.5 and not 1,5, as scripts expect it and as over
        // SSH: the person's own region is not for agents.
        foreach (var name in to.Keys.Where(n => n.StartsWith("LC_", StringComparison.Ordinal)).ToList()) to.Remove(name);
        to["LANG"] = "en_US.UTF-8";
        if (terminal) to["TERM"] = "xterm-256color";
        else to.Remove("TERM");
        return to;
    }

    /// <summary>Runs it to its end. Once.</summary>
    public async Task<Result> Run(Output output)
    {
        await Task.Run(() =>
        {
            lock (gate)
            {
                try { Start(output); }
                catch
                {
                    isFinished = true;
                    throw;
                }
            }
        }).ConfigureAwait(false);
        return await waiting.Task.ConfigureAwait(false);
    }

    /// <summary>Keys typed in its terminal. Before it runs they are kept for it.</summary>
    public void Write(ReadOnlyMemory<byte> data)
    {
        // Typed later: whoever called may use its memory again.
        var own = data.ToArray();
        lock (gate)
        {
            if (process is null) early.Add(own);
            else process.Type(own);
        }
    }

    public void Resize(TerminalSize size)
    {
        lock (gate)
        {
            if (terminal is null) return;
            terminal = size;
            if (!isFinished) process?.Resize(size);
        }
    }

    /// <summary>Ends it now, with what it started: asked first, then forced.</summary>
    public void Stop()
    {
        lock (gate)
        {
            isStopped = true;
            if (process is null || isFinished) return;
            process.Ask();
        }
        After(TimeSpan.FromSeconds(1), () => process.Kill());
    }

    // MARK: With the gate held

    /// <summary>Later, unless it is finished by then.</summary>
    private void After(TimeSpan delay, Action work) => _ = Task.Run(async () =>
    {
        await Task.Delay(delay).ConfigureAwait(false);
        lock (gate) { if (!isFinished) work(); }
    });

    private void Start(Output output)
    {
        if (isStopped) throw new DeviceFailure("stopped");
        CheckFolder(folder);
        var (executable, arguments) = program();
        var started = DevicePlatform.Current.Processes.Start(new ProcessPlan(executable, arguments, folder, Environment(terminal is not null), terminal));
        process = started;
        lock (Running) Running.Add(started);
        foreach (var data in early) started.Type(data);
        early.Clear();

        readers = [.. started.Outputs.Select(o => new Reader(o, async data =>
        {
            if (Take(data) is { } part) await output(o.Channel, part).ConfigureAwait(false);
        }, () => { lock (gate) Settle(); }))];
        foreach (var reader in readers) reader.Start();
        _ = Watch(started);
        if (timeout is { } limit)
        {
            // Longer than a timer can be is no limit.
            After(TimeSpan.FromMilliseconds(Math.Clamp(limit, 0, uint.MaxValue - 1)), () =>
            {
                started.Kill();
                Finish("timeout");
            });
        }
    }

    public static void CheckFolder(string path)
    {
        if (!Directory.Exists(path)) throw new DeviceFailure("ENOENT", $"No such folder: {path}");
    }

    /// <summary>The part of a piece that still goes out.</summary>
    private ReadOnlyMemory<byte>? Take(ReadOnlyMemory<byte> data)
    {
        lock (gate)
        {
            if (isFinished) return null;
            if (maxOutput is not { } most || passed + data.Length <= most)
            {
                passed += data.Length;
                return data;
            }
            // Read on all the same: the command must not block on it.
            result = result with { Truncated = true };
            var room = most - passed;
            passed = most;
            return room > 0 ? data[..(int)room] : null;
        }
    }

    private async Task Watch(IDeviceProcess started)
    {
        var end = await started.Exited.ConfigureAwait(false);
        lock (gate)
        {
            isExited = true;
            if (isFinished) return;
            result = result with { Code = end.Code, Signal = end.Signal };
            passedAtExit = passed;
            Settle();
            if (!isFinished) WaitForRest(TimeSpan.FromSeconds(3), -1);
        }
    }

    /// <summary>Something left behind may hold the output open for good. A slow
    /// line is no such thing: what the command itself wrote last, at most
    /// a full pipe and a piece on its way for each output, still goes out.
    /// `seen`: how far the outputs were at the last look. Between two
    /// pieces, and after the last, nothing moves for a moment.</summary>
    private void WaitForRest(TimeSpan delay, long seen) => After(delay, () =>
    {
        var steps = readers.Sum(r => r.Steps);
        var isMoving = steps != seen || readers.Any(r => r.IsDelivering);
        if (isMoving && passed - passedAtExit <= readers.Count * 2L * DeviceProtocol.Piece) WaitForRest(TimeSpan.FromSeconds(0.3), steps);
        else Finish("held-open");
    });

    private void Settle()
    {
        if (isExited && !isFinished && readers.All(r => r.IsDone)) Finish(null);
    }

    private void Finish(string? ended)
    {
        Debug.Assert(process is not null);
        isFinished = true;
        lock (Running) Running.Remove(process);
        result = result with { Ended = ended };
        process.Release();
        waiting.TrySetResult(result);
    }

    // MARK: All of them

    private static readonly HashSet<IDeviceProcess> Running = [];

    /// <summary>Before the app quits: what runs for agents goes with it.</summary>
    public static void StopAll()
    {
        List<IDeviceProcess> all;
        lock (Running) all = [.. Running];
        if (all.Count == 0) return;
        foreach (var one in all) one.Ask();
        Thread.Sleep(300);
        foreach (var one in all) one.Kill();
    }

    /// <summary>Reads one end of a pipe or terminal and closes it, on a thread of its own.</summary>
    private sealed class Reader(IProcessOutput source, Func<ReadOnlyMemory<byte>, Task> onData, Action onEnd)
    {
        private volatile bool isDone;
        private volatile bool isDelivering;
        private long steps;

        public bool IsDone => isDone;
        /// <summary>A piece was read and is not yet on its way.</summary>
        public bool IsDelivering => isDelivering;
        /// <summary>Grows with every piece that is read and every one that is on its way.</summary>
        public long Steps => Interlocked.Read(ref steps);

        public void Start() => new Thread(Read, 256 * 1024) { IsBackground = true, Name = "somora output" }.Start();

        private void Read()
        {
            var buffer = new byte[DeviceProtocol.Piece];
            using (source)
            {
                while (source.Read(buffer) is > 0 and var length)
                {
                    isDelivering = true;
                    Interlocked.Increment(ref steps);
                    // The next one only then. Whoever takes it may keep it.
                    try { onData(buffer.AsMemory(0, length).ToArray()).GetAwaiter().GetResult(); }
                    catch (Exception e) when (e is not OutOfMemoryException) { Trace.TraceWarning($"output was not taken: {e.Message}"); }
                    isDelivering = false;
                    Interlocked.Increment(ref steps);
                }
            }
            isDone = true;
            onEnd();
        }
    }
}
