using System.Diagnostics;
using System.Globalization;

namespace Somora.Core;

/// <summary>What an agent did or wanted to do here, for the menu bar and the log.</summary>
public sealed record DeviceDeed
{
    public Guid Id { get; init; } = Guid.NewGuid();
    public required string Agent { get; init; }
    public string? Session { get; init; }
    /// <summary>read, write, list, search, run …</summary>
    public required string Kind { get; init; }
    /// <summary>The command or path.</summary>
    public required string What { get; init; }
    public required DateTimeOffset Started { get; init; }
    /// <summary>Null while it runs.</summary>
    public string? Outcome { get; init; }
    public DateTimeOffset? Ended { get; init; }

    /// <summary>Without what somora puts in front of tmux commands, which says
    /// nothing. Only that very text: any other change of the path shows.</summary>
    public string Command => What.StartsWith(TmuxPath, StringComparison.Ordinal) ? What[TmuxPath.Length..] : What;
    // REMOTE_PATH_PREFIX in src/tmux/remote-sessions.ts.
    private const string TmuxPath = """PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; export PATH; """;

    /// <summary>The person, who opened a terminal on this machine in the web client.</summary>
    public bool IsPerson => Agent == "you";

    /// <summary>Kinds of what agents do on the screen; never merged in the log.</summary>
    public static readonly IReadOnlySet<string> ScreenKinds = new HashSet<string> { "windows", "look", "open", "click", "double_click", "right_click", "type", "set", "select", "press", "scroll", "drag", "menu" };
}

/// <summary>Does what comes over one line, as far as the person allows it. Level
/// and pause are checked before anything happens, here and nowhere else.</summary>
/// <remarks>An actor in Swift. Here a lock guards the state; it is never held
/// while something is waited for, which is where an actor lets others in.</remarks>
public sealed class DeviceHost
{
    public abstract record Message
    {
        private Message() { }
        public sealed record Text(string Json) : Message;
        public sealed record Data(byte[] Frame) : Message;
    }

    private sealed class Job(DeviceRequest request, DeviceDeed? deed)
    {
        public DeviceRequest Request { get; } = request;
        public DeviceDeed? Deed { get; } = deed;
        public DeviceCommand? Command { get; set; }
        /// <summary>What was sent for a file, until all of it is there.</summary>
        public MemoryStream? Content { get; set; }
        public Permit Permit { get; } = new();
        private readonly CancellationTokenSource stopped = new();
        public CancellationToken Stopped => stopped.Token;

        /// <summary>Ended from outside: what looks at the screen stops between its
        /// steps. Commands have their own stop.</summary>
        public void Interrupt()
        {
            // Not here: what listens to it must not run under the host's lock.
            if (Request.Op == "screen") _ = stopped.CancelAsync();
        }
    }

    /// <summary>Asked right before a file is changed: the system may hold a call until
    /// the person has answered a question, and by then it can be over.
    /// Also tells one job from a later one under the same number.</summary>
    private sealed class Permit
    {
        private volatile bool isOver;
        public void End() => isOver = true;
        public void Check() { if (isOver) throw new DeviceFailure("stopped"); }
    }

    /// <summary>For all files on their way together, more than any tool sends; a
    /// wrong server must not fill the memory.</summary>
    private const long LargestFile = 256 * 1024 * 1024;

    private readonly Lock gate = new();
    private Allows allows;
    private bool isPaused;
    /// <summary>With files and commands: agents also see and use windows.</summary>
    private bool screen;
    private readonly IScreenAccess? display;
    private readonly Dictionary<uint, Job> jobs = [];
    private bool isClosed;
    private readonly string searcher;
    private readonly DeviceJobs background;
    private readonly Func<Message, Task> send;
    private readonly Action<DeviceDeed> onDeed;

    /// <param name="searcher">Where ripgrep is.</param>
    /// <param name="onDeed">Called in order and with the host's lock held: it has to hand
    /// the deed on and must not wait.</param>
    public DeviceHost(Allows allows, bool isPaused, string searcher, DeviceJobs background, Func<Message, Task> send, Action<DeviceDeed> onDeed, bool screen = false, IScreenAccess? display = null)
    {
        this.allows = allows;
        this.isPaused = isPaused;
        this.screen = screen;
        this.display = display;
        this.searcher = searcher;
        this.background = background;
        this.send = send;
        this.onDeed = onDeed;
    }

    /// <summary>The person changed it. What runs and is no longer allowed stops.
    /// All of it at once; the server hears of it afterwards.</summary>
    public void Set(Allows allows, bool isPaused, bool screen = false)
    {
        List<Message> messages = [];
        lock (gate)
        {
            this.allows = allows;
            this.isPaused = isPaused;
            this.screen = screen;
            foreach (var (id, job) in jobs.Where(j => Refusal(j.Value.Request.Op) is not null).ToList())
            {
                job.Command?.Stop();
                job.Interrupt();
                if (Failed(id, new DeviceFailure("stopped"), job.Permit) is { } message) messages.Add(message);
            }
            // The screen ends in the background, in order: a look allowed again later
            // waits for it, so a stop from before cannot end it.
            if (display is not null && Refusal("screen") is not null)
            {
                var before = screenStops;
                screenStops = Task.Run(async () =>
                {
                    await before.ConfigureAwait(false);
                    await Quietly(display.Stop).ConfigureAwait(false);
                });
            }
        }
        if (messages.Count > 0) _ = Task.Run(async () => { foreach (var message in messages) await Send(message).ConfigureAwait(false); });
    }

    /// <summary>Stops of the screen still under way; a new look comes after them.</summary>
    private Task screenStops = Task.CompletedTask;

    /// <summary>The line is gone: direct commands end with it, and so does the
    /// use of the screen through it.</summary>
    public void Close()
    {
        lock (gate)
        {
            isClosed = true;
            foreach (var (id, job) in jobs.ToList())
            {
                job.Command?.Stop();
                job.Interrupt();
                Finish(id, "connection lost", job.Permit);
            }
        }
        if (display is not null) _ = Task.Run(() => Quietly(display.EndControl));
    }

    public async Task Receive(ServerMessage message)
    {
        switch (message)
        {
            case ServerMessage.Open(var request):
                await Open(request).ConfigureAwait(false);
                break;
            case ServerMessage.End(var id):
                lock (gate)
                {
                    if (isClosed || !jobs.TryGetValue(id, out var job) || job.Content is not { } content) return;
                    job.Content = null;
                    _ = Task.Run(() => Perform(id, content.GetBuffer().AsMemory(0, (int)content.Length), job));
                }
                break;
            case ServerMessage.Resize(var id, var size):
                lock (gate) { if (!isClosed) jobs.GetValueOrDefault(id)?.Command?.Resize(size); }
                break;
            case ServerMessage.Cancel(var id):
                lock (gate)
                {
                    if (isClosed || !jobs.TryGetValue(id, out var job)) return;
                    job.Command?.Stop();
                    job.Interrupt();
                    Finish(id, "stopped by somora", job.Permit);
                }
                break;
        }
    }

    public async Task Receive(ReadOnlyMemory<byte> frame)
    {
        if (DeviceProtocol.Parse(frame) is not var (id, channel, data) || channel != DeviceProtocol.Channel.Input) return;
        Job? job;
        lock (gate)
        {
            if (!jobs.TryGetValue(id, out job)) return;
            if (job.Command is { } command)
            {
                command.Write(data);
                return;
            }
            if (job.Content is not { } content) return;
            if (jobs.Values.Sum(j => j.Content?.Length ?? 0) + data.Length <= LargestFile)
            {
                content.Write(data.Span);
                return;
            }
        }
        await Fail(id, new DeviceFailure("too-large", "The file is too large to be sent."), job.Permit).ConfigureAwait(false);
    }

    // MARK: One operation

    private DeviceFailure? Refusal(string op)
    {
        if (op == "info") return null;
        if (isPaused) return new DeviceFailure("paused");
        return allows switch
        {
            // A list of what it allows: whatever comes new is not among it.
            Allows.Files => FileOps.Contains(op) ? null : new DeviceFailure("files-only"),
            Allows.FilesAndCommands => op == "screen" && !screen ? new DeviceFailure("no-screen") : null,
            _ => new DeviceFailure("nothing-allowed"),
        };
    }

    private static readonly HashSet<string> FileOps = ["stat", "realpath", "list", "read", "mkdir", "write", "search"];

    private DeviceDeed? DeedOf(DeviceRequest request)
    {
        // Looking a path up before the real call is not worth a line, nor
        // giving up the screen.
        if (request.Op is "info" or "stat" or "realpath" or "job-status" || request is { Op: "screen", Action: "release" }) return null;
        var isScreen = request.Op == "screen";
        return new DeviceDeed
        {
            Agent = request.Agent,
            Session = request.Session,
            Kind = !isScreen ? request.Op : request.Action == "act" ? request.Verb ?? "act" : request.Action ?? "screen",
            What = isScreen ? AboutScreen(request)
                : request.Command ?? (request.Job is { } name ? AboutJob(name) : (request.Pattern is { } pattern ? $"{pattern}  in " : "") + (request.Path is { } path ? Shown(path) : "")),
            Started = DateTimeOffset.Now,
        };
    }

    private static string Shown(string path) => OperatingSystem.IsWindows() ? Platform.Windows.WindowsPaths.Shown(path) : path;

    private async Task Open(DeviceRequest request)
    {
        var id = request.Id;
        var job = new Job(request, DeedOf(request));
        DeviceFailure? refusal;
        lock (gate)
        {
            if (isClosed || !jobs.TryAdd(id, job)) return;
            refusal = Refusal(request.Op);
            if (refusal is null)
            {
                if (job.Deed is { } deed) onDeed(deed);
                if (request.Op == "write")
                {
                    job.Content = new MemoryStream();
                }
                else
                {
                    // Made here and not when it starts: keys typed right after the
                    // request are already for it.
                    if (request is { Op: "run", Command: { } command })
                    {
                        job.Command = DeviceCommand.InShell(command, request.Cwd ?? DeviceInfo.HomeFolder, request.Terminal, request.TimeoutMs, request.MaxOutput);
                    }
                    _ = Task.Run(() => Perform(id, default, job));
                }
            }
        }
        if (refusal is not null) await Fail(id, refusal, job.Permit).ConfigureAwait(false);
    }

    /// <summary>The job of this permit is still the one under this number, which may be
    /// in use again once it was stopped.</summary>
    private bool IsCurrent(uint id, Permit permit)
    {
        lock (gate) return jobs.TryGetValue(id, out var job) && job.Permit == permit;
    }

    private async Task Perform(uint id, ReadOnlyMemory<byte> content, Job job)
    {
        var request = job.Request;
        var permit = job.Permit;
        DeviceFailure? refusal;
        lock (gate)
        {
            if (!IsCurrent(id, permit)) return;
            // Allowed when it was asked for; still so now that it happens?
            refusal = Refusal(request.Op);
        }
        try
        {
            if (refusal is not null) throw refusal;
            var path = request.Path ?? "";
            switch (request.Op)
            {
                case "info": await Done(id, DeviceInfo.Now(), permit).ConfigureAwait(false); break;
                case "stat": await Done(id, await OnDisk(() => DeviceFiles.About(path)).ConfigureAwait(false), permit).ConfigureAwait(false); break;
                case "realpath": await Done(id, await OnDisk(() => DeviceFiles.Resolve(path)).ConfigureAwait(false), permit).ConfigureAwait(false); break;
                case "list": await Done(id, await OnDisk(() => DeviceFiles.List(path)).ConfigureAwait(false), permit).ConfigureAwait(false); break;
                case "mkdir":
                    await OnDisk(() => DeviceFiles.MakeFolder(path, permit.Check)).ConfigureAwait(false);
                    await Done(id, true, permit).ConfigureAwait(false);
                    break;
                case "write":
                    await OnDisk(() => DeviceFiles.Write(path, content, request.Mode ?? "", request.Permissions, permit.Check)).ConfigureAwait(false);
                    await Done(id, true, permit, $"{content.Length} bytes").ConfigureAwait(false);
                    break;
                case "read": await Read(id, path, permit).ConfigureAwait(false); break;
                case "search":
                    await OnDisk(() => DeviceFiles.Resolve(path)).ConfigureAwait(false);
                    await Run(id, new DeviceCommand(searcher, DeviceFiles.SearchArguments(request, path), DeviceInfo.RootFolder, timeout: request.TimeoutMs, maxOutput: request.MaxOutput), job).ConfigureAwait(false);
                    break;
                case "job-start":
                    if (request is not { Job: { } name, Command: { } command }) throw new DeviceFailure("bad-request", "No command was given.");
                    // Started and then told: a pause in between does not end it
                    // any more than one a moment later.
                    await Done(id, await OnDisk(() => background.Start(name, command, request.Cwd, request.Agent, request.Session, permit.Check)).ConfigureAwait(false), permit, "runs in the background").ConfigureAwait(false);
                    break;
                case "job-status": await Done(id, background.ReportOf(request.Job ?? ""), permit).ConfigureAwait(false); break;
                case "job-log":
                    await Done(id, await background.Tail(request.Job ?? "", Math.Min(request.MaxOutput ?? 0, 16 * 1024 * 1024), (channel, data) =>
                    {
                        permit.Check();
                        return Send(new Message.Data(DeviceProtocol.Frame(id, channel, data.Span)));
                    }).ConfigureAwait(false), permit).ConfigureAwait(false);
                    break;
                case "job-kill":
                    var delivered = background.Signal(request.Job ?? "", request.Signal ?? "");
                    await Done(id, new Dictionary<string, bool> { ["delivered"] = delivered }, permit, delivered ? "told to stop" : "had ended").ConfigureAwait(false);
                    break;
                case "run":
                    await Run(id, job.Command ?? throw new DeviceFailure("bad-request", "No command was given."), job).ConfigureAwait(false);
                    break;
                case "screen": await Screen(id, job).ConfigureAwait(false); break;
                default: throw new DeviceFailure("unknown-operation", $"This version of the somora app does not know '{request.Op}'.");
            }
        }
        catch (Exception e)
        {
            await Fail(id, e as DeviceFailure ?? new DeviceFailure("failed", e.Message), permit).ConfigureAwait(false);
        }
    }

    /// <summary>Windows and what is in them. Titles, labels, typed text and
    /// pictures do not go into the log, only which program.</summary>
    private async Task Screen(uint id, Job job)
    {
        var (request, permit, stopped) = (job.Request, job.Permit, job.Stopped);
        if (display is null) throw new DeviceFailure("no-screen");
        Task stops;
        lock (gate) stops = screenStops;
        await stops.ConfigureAwait(false);
        // Allowed when it began; still so after waiting for a stop?
        lock (gate) { if (Refusal("screen") is { } refusal) throw refusal; }
        // Still this very job? Its number may be in use again after a
        // stop; nothing goes out under it then. Done looks once more.
        var who = new ScreenWho(request.Agent, request.Session ?? "", request.Turn);
        switch (request.Action)
        {
            case "windows":
                var windows = await display.Windows(request.App, stopped).ConfigureAwait(false);
                await Done(id, new Dictionary<string, object> { ["windows"] = windows }, permit, $"{windows.Count} window{(windows.Count == 1 ? "" : "s")}").ConfigureAwait(false);
                break;
            case "look":
                if (request.Window is not { } window) throw new DeviceFailure("bad-request", "No window was given.");
                var (look, picture) = await display.Look(window, request.Find, request.Picture ?? true, request.MaxEdge ?? 0, who.Key, stopped).ConfigureAwait(false);
                if (!await SendPicture(id, picture, permit).ConfigureAwait(false)) return;
                await Done(id, look, permit, $"looked at {look.Window.App}{(picture is null ? "" : ", with a picture")}").ConfigureAwait(false);
                break;
            case "open":
                var opened = await display.Open(request.App, request.File, request.Url, who, stopped).ConfigureAwait(false);
                await Done(id, opened, permit, $"{opened.Outcome} in {opened.App}").ConfigureAwait(false);
                break;
            case "act":
                if (request is not { Window: { } on, Verb: { } verb }) throw new DeviceFailure("bad-request", "No window or hand was given.");
                var act = new ScreenAct
                {
                    Verb = verb, Window = on, Element = request.Element, X = request.X, Y = request.Y, To = request.To, ToX = request.ToX, ToY = request.ToY,
                    Text = request.Text, Value = request.Value, Keys = request.Keys, Direction = request.Direction, Amount = request.Amount, Menu = request.Menu,
                    Front = request.Front ?? false, Picture = request.Picture ?? false, MaxEdge = request.MaxEdge ?? 0,
                };
                var (acted, after) = await display.Act(act, who, stopped).ConfigureAwait(false);
                if (!await SendPicture(id, after, permit).ConfigureAwait(false)) return;
                await Done(id, acted, permit, AboutActed(acted)).ConfigureAwait(false);
                break;
            case "release":
                var released = await display.Release(who, request.Ended ?? false).ConfigureAwait(false);
                await Done(id, new Dictionary<string, bool> { ["released"] = released }, permit).ConfigureAwait(false);
                break;
            default: throw new DeviceFailure("unknown-operation", $"This version of the somora app does not know the screen action '{request.Action}'.");
        }
    }

    /// <summary>In pieces on the output channel; false when the job is over.</summary>
    private async Task<bool> SendPicture(uint id, byte[]? picture, Permit permit)
    {
        for (var at = 0; at < (picture?.Length ?? 0); at += DeviceProtocol.Piece)
        {
            if (!IsCurrent(id, permit)) return false;
            await Send(new Message.Data(DeviceProtocol.Frame(id, DeviceProtocol.Channel.Output, picture.AsSpan(at, Math.Min(DeviceProtocol.Piece, picture!.Length - at))))).ConfigureAwait(false);
        }
        return true;
    }

    /// <summary>"sent in TextEdit: 12 of 40 characters arrived, in front"</summary>
    public static string AboutActed(ScreenActed acted)
    {
        var text = $"{acted.Outcome} in {acted.App}";
        var hasWhy = acted.Why is not null && acted.Outcome != "done";
        if (hasWhy) text += $": {ScreenWords.Why.GetValueOrDefault(acted.Why!, acted.Why!)}";
        if (acted is { Arrived: { } arrived, Of: { } of } && arrived != of) text += string.Create(CultureInfo.InvariantCulture, $"{(hasWhy ? "," : ":")} {arrived} of {of} characters arrived");
        if (acted.Closed == true) text += ", the window closed";
        if (acted.Front) text += ", in front";
        return text;
    }

    public static string AboutScreen(DeviceRequest request) => request.Action switch
    {
        "windows" => request.App is { } app ? $"windows of {app}" : "all windows",
        "look" => $"window w{request.Window ?? 0}",
        "open" => request.App is { } app ? $"the program {app}" : request.File is not null ? "a file" : "a web address",
        // What it did, never what it typed or chose.
        "act" => $"{ScreenWords.Deed(request)} in window w{request.Window ?? 0}",
        _ => request.Action ?? "",
    };

    private async Task Read(uint id, string path, Permit permit)
    {
        await using var file = await OnDisk(() => DeviceFiles.OpenForReading(path)).ConfigureAwait(false);
        long total = 0;
        while (IsCurrent(id, permit) && await Task.Run(() => DeviceFiles.ReadPiece(file)).ConfigureAwait(false) is { } piece)
        {
            if (!IsCurrent(id, permit)) return;
            total += piece.Length;
            await Send(new Message.Data(DeviceProtocol.Frame(id, DeviceProtocol.Channel.Output, piece))).ConfigureAwait(false);
        }
        await Done(id, true, permit, string.Create(CultureInfo.InvariantCulture, $"{total} bytes")).ConfigureAwait(false);
    }

    private async Task Run(uint id, DeviceCommand command, Job job)
    {
        lock (gate)
        {
            if (!IsCurrent(id, job.Permit)) return;
            job.Command = command;
        }
        var result = await command.Run(async (channel, data) =>
        {
            // Its number may be in use again once it was stopped.
            if (IsCurrent(id, job.Permit)) await Send(new Message.Data(DeviceProtocol.Frame(id, channel, data.Span))).ConfigureAwait(false);
        }).ConfigureAwait(false);
        var outcome = result.Ended == "timeout" ? "stopped at the time limit" : result.Code is { } code ? string.Create(CultureInfo.InvariantCulture, $"code {code}") : $"signal {result.Signal ?? "?"}";
        await Done(id, result, job.Permit, outcome).ConfigureAwait(false);
    }

    /// <summary>Not on the threads everything else shares: a question by the system
    /// about a folder, or a drive that sleeps, holds the call.</summary>
    private static Task<T> OnDisk<T>(Func<T> work) => Task.Factory.StartNew(work, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    private static Task OnDisk(Action work) => Task.Factory.StartNew(work, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    /// <summary>A background command by what it runs; its number says nothing.</summary>
    private string AboutJob(string id)
    {
        try { return background.Command(id); } catch (DeviceFailure) { return id; }
    }

    // MARK: Its end

    private sealed record DoneMessage(uint Id, object Result)
    {
        public string T => "done";
    }

    private sealed record FailMessage(uint Id, string Code, string Message)
    {
        public string T => "fail";
    }

    private static Message.Text Say<T>(T message) => new(System.Text.Json.JsonSerializer.Serialize(message, Json.Options));

    private async Task Done(uint id, object result, Permit permit, string outcome = "ok")
    {
        lock (gate) { if (!Finish(id, outcome, permit)) return; }
        await Send(Say(new DoneMessage(id, result))).ConfigureAwait(false);
    }

    private async Task Fail(uint id, DeviceFailure failure, Permit permit)
    {
        Message? message;
        lock (gate) message = Failed(id, failure, permit);
        if (message is not null) await Send(message).ConfigureAwait(false);
    }

    private static readonly IReadOnlyDictionary<string, string> Words = new Dictionary<string, string>(ScreenWords.Failures)
    {
        ["paused"] = "refused: paused",
        ["nothing-allowed"] = "refused: nothing is allowed",
        ["files-only"] = "refused: files only",
        ["no-screen"] = "refused: not the screen",
        ["no-rights"] = "refused: macOS has not given the right",
        ["locked"] = "refused: locked",
        ["protected"] = "refused: only for you",
        ["macos-asks"] = "refused: Windows is asking you",
        ["app-files"] = "refused: belongs to somora",
        ["stopped"] = "stopped by you",
        ["no-window"] = "the window is closed",
    };

    /// <summary>Ends it, with the lock held; what the server is told, or null when it had already ended.</summary>
    private Message? Failed(uint id, DeviceFailure failure, Permit permit)
    {
        // On the screen the reason may quote a window; the log says only what kind of failure.
        var request = jobs.GetValueOrDefault(id)?.Request;
        var outcome = Words.GetValueOrDefault(failure.Code) ?? (request?.Op == "screen" ? "failed"
            : request?.Path is { Length: > 0 } path ? failure.Message.Replace(path, Shown(path), StringComparison.Ordinal) : failure.Message);
        return Finish(id, outcome, permit) ? Say(new FailMessage(id, failure.Code, failure.Message)) : null;
    }

    /// <summary>With the lock held. False when it had already ended.</summary>
    private bool Finish(uint id, string outcome, Permit permit)
    {
        if (!IsCurrent(id, permit) || !jobs.Remove(id, out var job)) return false;
        job.Permit.End();
        if (job.Deed is { } deed) onDeed(deed with { Outcome = outcome, Ended = DateTimeOffset.Now });
        return true;
    }

    /// <summary>A failed send shows when receiving ends, too; no operation fails by it.</summary>
    private Task Send(Message message) => Quietly(() => send(message));

    private static async Task Quietly(Func<Task> work)
    {
        try { await work().ConfigureAwait(false); }
        catch (Exception e) when (e is not OutOfMemoryException) { Trace.TraceWarning($"the line: {e.Message}"); }
    }
}
