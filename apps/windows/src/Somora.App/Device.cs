using System.Net.NetworkInformation;
using Somora.Core;
using Somora.Core.Platform;

namespace Somora.App;

/// <summary>This PC as a machine agents can use on the connected server: the pairing, the
/// line to the server, and what agents do here. Used on the thread of the windows; what
/// comes in on others is told there, one after the other.</summary>
internal sealed class Device
{
    public abstract record State
    {
        public sealed record Connecting : State;
        public sealed record Connected : State;
        /// <summary>Not connected, with the reason.</summary>
        public sealed record Waiting(string Reason) : State;
        /// <summary>The server does not know this PC any more.</summary>
        public sealed record Removed : State;
    }

    /// <summary>What did not work, for the person.</summary>
    public sealed class Refusal(string text, string? suggestedName = null) : Exception(text)
    {
        public string? SuggestedName { get; } = suggestedName;
    }

    /// <summary>What goes on by itself.</summary>
    public sealed record Left(IReadOnlyList<DeviceJobs.Record> Jobs, IReadOnlyList<DeviceTmux.Session> Sessions)
    {
        public bool IsEmpty => Jobs.Count == 0 && Sessions.Count == 0;
        public bool Equals(Left? other) => other is not null && Jobs.SequenceEqual(other.Jobs) && Sessions.SequenceEqual(other.Sessions);
        public override int GetHashCode() => HashCode.Combine(Jobs.Count, Sessions.Count);
    }

    public const string NotPrivate = "The connection to this server is not encrypted, so agents cannot use this PC over it. Connect with https://, over Tailscale, or to a server on this PC.";

    public Pairing? Pairing { get; private set; }
    public State Status { get; private set; } = new State.Connecting();
    /// <summary>What agents do here right now, oldest first.</summary>
    public IReadOnlyList<DeviceDeed> Deeds => deeds;
    /// <summary>What the person has to know about the pairing on this PC.</summary>
    public string? Problem { get; private set; }
    /// <summary>The agent whose turn uses the screen here now.</summary>
    public string? Controlling { get; private set; }
    /// <summary>What agents left running here: it goes on when access is paused.</summary>
    public Left Remaining { get; private set; } = new([], []);

    /// <summary>Anything above is different now.</summary>
    public event Action Changed = () => { };
    /// <summary>The log has more lines.</summary>
    public event Action Logged = () => { };
    /// <summary>After the shortcut stopped agents: show what still runs in the background.</summary>
    public Action OnStopped { get; set; } = () => { };

    public DeviceLog Activity { get; }
    public Uri Server => client.Url;

    private readonly ServerClient client;
    private readonly PairingFile file;
    private readonly MachineNumber number;
    private readonly Journal journal;
    private readonly DeviceJobs background;
    /// <summary>The one place that sees windows for agents, whichever line asks.</summary>
    private readonly DeviceScreen screen;
    private readonly SynchronizationContext? home = SynchronizationContext.Current;
    private readonly List<DeviceDeed> deeds = [];
    /// <summary>Repeated ones that may be over before they are worth showing.</summary>
    private readonly HashSet<Guid> waiting = [];
    /// <summary>This PC's other names on the server, over SSH.</summary>
    private HashSet<string> otherNames = [];
    private CancellationTokenSource? work;
    private DeviceLine? line;
    /// <summary>The app turned to another server; nothing starts here any more.</summary>
    private bool isStopped;
    private int networkChanges;

    /// <param name="folder">The app's own, closed to agents.</param>
    /// <param name="output">What background commands write, for agents to read.</param>
    /// <param name="hardwareNumber">Asks the machine, for tests.</param>
    /// <param name="screen">With a stand-in for Cua, for tests.</param>
    public Device(ServerClient client, string folder, string output, Func<string>? hardwareNumber = null, DeviceScreen? screen = null)
    {
        this.client = client;
        file = new PairingFile(Path.Combine(folder, "device.json"));
        number = new MachineNumber(Path.Combine(folder, "machine.json"), hardwareNumber ?? (() => DevicePlatform.Current.Machine.HardwareNumber));
        Activity = new DeviceLog(Path.Combine(folder, "Activity"));
        journal = new Journal(Activity);
        background = new DeviceJobs(Path.Combine(folder, "Background"), output);
        this.screen = screen ?? new DeviceScreen(new CuaDriver(CuaProgram, DeviceFiles.Own));
        Pairing = file.Pairing(client.Url);
    }

    /// <summary>Cua Driver, which the build puts beside the app.</summary>
    private static string CuaProgram { get; } = Path.Combine(AppContext.BaseDirectory, OperatingSystem.IsWindows() ? "cua-driver.exe" : "cua-driver");

    public void Start()
    {
        _ = screen.Watch(agent => Post(() =>
        {
            if (Controlling == agent) return;
            Controlling = agent;
            Changed();
        }));
        NetworkChange.NetworkAddressChanged += NetworkChanged;
        Connect();
    }

    public void Stop()
    {
        isStopped = true;
        NetworkChange.NetworkAddressChanged -= NetworkChanged;
        Disconnect();
        StopScreen();
        journal.Close();
    }

    /// <summary>The app ends, and with it what runs here for agents.</summary>
    public void Quit()
    {
        // First the line: a command ended by this must not look like one that
        // ended by itself.
        Stop();
        DeviceCommand.StopAll();
        // Cua ends by itself with the app; an update right after it needs its file free.
        Task.Run(async () =>
        {
            await screen.Stop();
            await screen.Cua.Gone();
        }).Wait(TimeSpan.FromSeconds(1.5));
        foreach (var deed in deeds.Where(d => d.Outcome is null)) journal.Add(deed with { Outcome = "the app was quit" });
    }

    /// <summary>After sleep or in another network: is the line still there?</summary>
    public void Wake()
    {
        if (isStopped || Pairing is null || Status is State.Removed) return;
        if (Status is State.Connected && line is { } open) _ = open.Check();
        else Connect();
    }

    /// <summary>Told on another thread, and several times for one change.</summary>
    private void NetworkChanged(object? sender, EventArgs e) => Post(async () =>
    {
        var change = ++networkChanges;
        await Task.Delay(1000);
        if (change == networkChanges) Wake();
    });

    private void Post(Action work)
    {
        if (home is null) work();
        else home.Post(_ => work(), null);
    }

    // What the person decides

    /// <summary>Throws a <see cref="Refusal"/>.</summary>
    public async Task Pair(string name, AgentLevel level, string description)
    {
        if (!await Task.Run(() => PrivateLine.Leads(client.Url))) throw new Refusal(NotPrivate);
        ServerClient.Paired made;
        try
        {
            var (mark, model) = await Task.Run(() => (ThisMac.Mark(number.Value()), DevicePlatform.Current.Machine.Model));
            made = await client.Pair(name, mark, model, DeviceInfo.System, description);
        }
        catch (ServerClient.PairingProblem e) { throw new Refusal(e.Message, e.Suggestion); }
        catch (Exception e) { throw new Refusal(Problems.Text(e)); }
        var pairing = new Pairing { Id = made.Id, Secret = made.Secret, Name = made.Name, Allows = level.Allows(), Screen = level == AgentLevel.Screen };
        try { file.Set(pairing, client.Url); }
        catch (Exception e)
        {
            // Without its secret this PC could not come back.
            try { await client.Unpair(made.Id); } catch (Exception other) { Log.Write($"the server keeps a pairing that is not used: {other.Message}"); }
            throw new Refusal($"The pairing could not be stored: {e.Message}");
        }
        Pairing = pairing;
        Problem = null;
        Connect();
        Changed();
    }

    public void Set(AgentLevel level) => Change(p => p with { Allows = level.Allows(), Screen = level == AgentLevel.Screen });
    public void Set(bool isPaused) => Change(p => p with { IsPaused = isPaused });

    /// <summary>The shortcut is taken from other programs only while agents can do something
    /// here. On a Mac that is only with the screen.</summary>
    public bool NeedsStopKey => Pairing is { Allows: not Allows.Nothing };

    /// <summary>The shortcut: like Pause Agent Access, and then what runs on. It only ever
    /// stops; pressing it again lifts nothing.</summary>
    public async Task StopByKey()
    {
        if (Pairing is not { } pairing) return;
        if (!pairing.IsPaused) Set(isPaused: true);
        await LookForLeft();
        if (!Remaining.IsEmpty) OnStopped();
    }

    private void Change(Func<Pairing, Pairing> edit)
    {
        if (Pairing is not { } before) return;
        // In force at once, whatever happens to the file.
        Pairing = edit(before);
        line?.Allow(Pairing.Allows, Pairing.IsPaused, Pairing.AllowsScreen);
        // Without a line, too: Cua does not wait for the next connection to end. With one,
        // the line stops it in order with the changes.
        if (line is null && (Pairing.IsPaused || !Pairing.AllowsScreen)) StopScreen();
        Store();
        Changed();
    }

    private void StopScreen() => _ = screen.Stop();

    private void Store()
    {
        try
        {
            file.Set(Pairing, client.Url);
            Problem = null;
        }
        catch (Exception e)
        {
            Log.Write($"the pairing was not stored: {e.Message}");
            Problem = $"This could not be stored and holds only until somora quits: {e.Message}";
        }
    }

    /// <summary>Ends it on both sides. Nothing reaches this PC any more from the start,
    /// whatever the server answers.</summary>
    /// <returns>What the person should know.</returns>
    public async Task<string?> Unpair()
    {
        if (Pairing is not { } pairing) return null;
        var wasRemoved = Status is State.Removed;
        Disconnect();
        StopScreen();
        Pairing = null;
        otherNames = [];
        Store();
        Changed();
        if (wasRemoved) return null;
        try { await client.Unpair(pairing.Id); }
        catch (Exception e) { return $"This PC is closed to agents. The server did not confirm it, so its name may still be listed there: {Problems.Text(e)}"; }
        return null;
    }

    // The line

    private void Disconnect()
    {
        work?.Cancel();
        work = null;
        line = null;
    }

    private void Connect()
    {
        Disconnect();
        if (Pairing is not { } pairing || isStopped) return;
        Status = new State.Connecting();
        work = new CancellationTokenSource();
        _ = Run(pairing.Id, pairing.Secret, work.Token);
    }

    private async Task Run(string id, string secret, CancellationToken cancel)
    {
        try
        {
            var attempt = 0;
            while (true)
            {
                var pause = Math.Min(30, 1 << Math.Min(attempt, 5));
                attempt++;
                var (way, info, keys) = await Task.Run(() => (PrivateLine.Way(client.Url), DeviceInfo.Now(), DeviceInfo.HostKeys()));
                // Read only now: the person may have changed it meanwhile.
                if (cancel.IsCancellationRequested || Pairing is not { } pairing) return;
                if (way is null)
                {
                    Show(new State.Waiting(NotPrivate));
                    pause = 30;
                }
                else
                {
                    var next = new DeviceLine(way, $"{id}:{secret}", DeviceLine.Hello(pairing, info, keys), background, screen, happened => Post(() =>
                    {
                        // Written down also when the person has moved on to another
                        // server meanwhile.
                        if (happened is DeviceLine.Event.Deed({ Outcome: not null } deed)) journal.Add(deed);
                        // A deed that ends with its line still has to go from the list.
                        if (!cancel.IsCancellationRequested || happened is DeviceLine.Event.Deed) Handle(happened);
                    }));
                    line = next;
                    var end = await Task.Run(() => next.Run(cancel));
                    if (cancel.IsCancellationRequested) return;
                    line = null;
                    if (next.WasConnected) (attempt, pause) = (1, 1);
                    switch (end)
                    {
                        case DeviceLine.End.Removed:
                            Show(new State.Removed());
                            StopScreen();
                            return;
                        case DeviceLine.End.Replaced:
                            Show(new State.Waiting("This PC is connected from another copy of the app."));
                            pause = 30;
                            break;
                        case DeviceLine.End.OtherVersion(var text):
                            Show(new State.Waiting($"The app and the server do not match: {text}"));
                            pause = 30;
                            break;
                        case DeviceLine.End.Lost(var text):
                            Show(new State.Waiting(text));
                            break;
                    }
                }
                await Task.Delay(TimeSpan.FromSeconds(pause), cancel);
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception e)
        {
            Log.Write($"the line to the server ended for good: {e}");
            if (!cancel.IsCancellationRequested) Show(new State.Waiting(Problems.Text(e)));
        }
    }

    private void Show(State next)
    {
        if (Status == next) return;
        Status = next;
        Changed();
    }

    private void Handle(DeviceLine.Event happened)
    {
        switch (happened)
        {
            case DeviceLine.Event.Connected(var name):
                Show(new State.Connected());
                Rename(name);
                _ = AskOtherNames();
                break;
            case DeviceLine.Event.Renamed(var name):
                Rename(name);
                break;
            case DeviceLine.Event.Deed(var deed):
                Note(deed);
                break;
        }
    }

    private void Rename(string name)
    {
        if (Pairing is not { } pairing || pairing.Name == name) return;
        Pairing = pairing with { Name = name };
        Store();
        Changed();
    }

    private async Task AskOtherNames()
    {
        if (Pairing?.Id is not { } id) return;
        try
        {
            var names = await client.OtherNames(id);
            if (Pairing?.Id == id) otherNames = [.. names];
        }
        catch (Exception e) { Log.Write($"this PC's other names are not known: {e.Message}"); }
    }

    /// <summary>A terminal on the resource of this name is here on this PC. A shell over SSH
    /// may be another user's, so that one goes the way asked for.</summary>
    public bool IsHere(string resource, string? tmux) => Pairing is { } pairing && (pairing.Name == resource || (tmux is not null && otherNames.Contains(resource)));

    // What goes on by itself

    public async Task LookForLeft()
    {
        try
        {
            var sessions = DeviceTmux.Sessions();
            var now = new Left(await Task.Run(background.Running), await sessions);
            if (now.Equals(Remaining)) return;
            Remaining = now;
            Changed();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Log.Write($"background commands are not known: {e.Message}"); }
    }

    public async Task End(DeviceJobs.Record job)
    {
        try { await Task.Run(() => background.StopForPerson(job.Id)); }
        catch (Exception e) { Log.Write($"a background command was not stopped: {e.Message}"); }
        await Task.Delay(200);
        await LookForLeft();
    }

    public async Task End(DeviceTmux.Session session)
    {
        await DeviceTmux.End(session);
        await LookForLeft();
    }

    private void Note(DeviceDeed deed)
    {
        if (deed.IsPerson)
        {
            if (deed.Outcome is not null) Logged();
        }
        else if (deed.Outcome is null)
        {
            if (journal.IsRepeat(deed))
            {
                // Watching is nothing to show each time, unless it takes long.
                waiting.Add(deed.Id);
                _ = Later(1, () => { if (waiting.Remove(deed.Id)) deeds.Add(deed); });
                return;
            }
            deeds.Add(deed);
            Changed();
        }
        else if (waiting.Remove(deed.Id)) Logged();
        else
        {
            if (deeds.FindIndex(d => d.Id == deed.Id) is >= 0 and var at) deeds[at] = deed;
            Logged();
            Changed();
            // A moment longer, or a quick one would never be seen.
            _ = Later(Math.Max(0, 1.5 - (DateTimeOffset.Now - deed.Started).TotalSeconds), () => deeds.RemoveAll(d => d.Id == deed.Id));
        }
    }

    private async Task Later(double seconds, Action change)
    {
        await Task.Delay(TimeSpan.FromSeconds(seconds));
        change();
        Changed();
    }

    /// <summary>What the window says about the line.</summary>
    public string Text(Pairing pairing) => Status switch
    {
        _ when pairing.IsPaused => "Agent access is paused",
        State.Connected => $"Connected to {Server.Host}",
        State.Waiting(var reason) => $"Not connected. {reason}",
        State.Removed => "The server no longer knows this PC. Stop using it here, then set it up again.",
        _ => "Connecting…",
    };

    /// <summary>Writes down what agents did.</summary>
    private sealed class Journal(DeviceLog log)
    {
        private readonly DeedRepeats repeats = new();
        private bool isClosed;

        public bool IsRepeat(DeviceDeed deed) => repeats.IsRepeat(deed);
        public void Add(DeviceDeed deed) => Write(isClosed ? [deed] : repeats.Add(deed));

        /// <summary>Nothing is held back any more: what still comes is written at once.</summary>
        public void Close()
        {
            isClosed = true;
            Write(repeats.Settle());
        }

        private void Write(IReadOnlyList<DeviceDeed> deeds)
        {
            foreach (var deed in deeds)
            {
                try { log.Add(deed); }
                catch (Exception e) { Log.Write($"the activity was not written down: {e.Message}"); }
            }
        }
    }
}
