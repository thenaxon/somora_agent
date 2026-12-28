using Somora.Core;

namespace Somora.App;

/// <summary>An entry of the tray's menu.</summary>
/// <param name="Badge">Shown at its right end.</param>
/// <param name="Action">Null: it only says something.</param>
/// <param name="IsOn">Has a mark in front.</param>
internal sealed record TrayEntry(string Text, string? Badge = null, Action? Action = null, IReadOnlyList<TrayEntry>? Entries = null, bool IsOn = false)
{
    public static readonly TrayEntry Line = new("");
}

internal enum TrayLook
{
    Offline,
    Online,
    /// <summary>An agent has something unread or a question.</summary>
    Waiting,
    /// <summary>An agent uses the screen: it may move things the person sees.</summary>
    Screen,
}

/// <summary>What the symbol in the tray and its menu say (`MenuBarItem` on a Mac): is the
/// server there, who is working, who has something unread, and which agent is at work on
/// this PC.</summary>
internal sealed class TrayMenu
{
    public Action<SessionRef> OnSession { get; set; } = _ => { };
    public Action OnDesktop { get; set; } = () => { };
    public Action OnConnect { get; set; } = () => { };
    public Action OnRemoveHere { get; set; } = () => { };
    /// <summary>Whether "Install somora on this PC…" has put a server here.</summary>
    public Func<bool> HasServerHere { get; set; } = () => false;
    public Action OnQuit { get; set; } = () => { };
    public Action OnDevice { get; set; } = () => { };
    public Action OnActivity { get; set; } = () => { };
    public Func<bool> OpensAtLogin { get; set; } = () => false;
    public Action OnLogin { get; set; } = () => { };
    /// <summary>On a Mac these are in the app's menu, which Windows does not have.</summary>
    public Updates? Updates { get; set; }

    public static (TrayLook Look, string Tip) Symbol(Monitor? monitor, Device? device = null)
    {
        var (look, tip) = OfServer(monitor);
        // The agents doing something on this PC right now.
        var here = device?.Deeds.Select(d => d.Agent).Distinct().ToList() ?? [];
        if (here.Count > 0) tip += $", {string.Join(" and ", here)} at work on this PC";
        return device?.Controlling is { } agent ? (TrayLook.Screen, $"{tip}, {agent} uses the screen; Ctrl+Alt+End stops it") : (look, tip);
    }

    private static (TrayLook Look, string Tip) OfServer(Monitor? monitor)
    {
        if (monitor?.Current is not Monitor.State.Online) return (TrayLook.Offline, "somora, not connected");
        var waiting = monitor.Waiting;
        // The number counts agents with something unread or a question; say so
        // where the pointer finds it (2026-12-21 report).
        return waiting == 0 ? (TrayLook.Online, "somora") : (TrayLook.Waiting, $"{waiting} {(waiting == 1 ? "agent has" : "agents have")} something unread or a question");
    }

    /// <summary>Built when it opens, so it is always current.</summary>
    /// <param name="chats">Those in windows of their own.</param>
    public IReadOnlyList<TrayEntry> Entries(Monitor? monitor, IEnumerable<SingleView.Chat> chats, Device? device = null)
    {
        var host = monitor?.Client.Url.Host ?? "somora";
        var entries = new List<TrayEntry>
        {
            new(monitor?.Current switch
            {
                null => "Not set up",
                Monitor.State.Connecting => $"Connecting to {host}…",
                Monitor.State.Online => $"Connected to {host}",
                Monitor.State.ServerTooOld(var have, var need) => $"{host} needs an update (has {have ?? "an old somora"}, needs {need})",
                _ => $"{host} does not answer",
            }),
        };
        if (monitor is { Current: Monitor.State.Online, Agents.Count: > 0 })
        {
            entries.Add(TrayEntry.Line);
            if (monitor.Waiting is > 0 and var waiting) entries.Add(new($"{waiting} with something unread or a question"));
            // Every state, not the first: working hid unread before.
            entries.AddRange(monitor.Agents.Select(agent => new TrayEntry(
                string.IsNullOrEmpty(agent.Icon) ? agent.Name : $"{agent.Icon} {agent.Name}",
                Badge(monitor.Activity.States(agent.Name)),
                Entries: Sessions(agent.Name, monitor))));
        }
        var open = chats.ToList();
        if (open.Count > 0)
        {
            entries.Add(TrayEntry.Line);
            entries.AddRange(open.Select(chat => new TrayEntry(
                WindowCoordinator.Title(chat),
                monitor is null ? null : Badge(monitor.Activity.States(chat.Agent, chat.Session)),
                () => OnSession(new(chat.Agent, chat.Session)))));
        }
        if (device is not null) entries.AddRange(About(device));
        entries.Add(TrayEntry.Line);
        entries.Add(new("Open at Login", Action: () => OnLogin(), IsOn: OpensAtLogin()));
        entries.Add(new("Open somora", Action: () => OnDesktop()));
        entries.Add(new("Connect to Server…", Action: () => OnConnect()));
        if (HasServerHere()) entries.Add(new("Remove somora from this PC…", Action: () => OnRemoveHere()));
        entries.Add(TrayEntry.Line);
        entries.Add(new($"somora {AppVersion.Text}"));
        entries.Add(new("Check for Updates…", Action: Updates is { CanCheck: true } updates ? () => _ = updates.Check() : null));
        entries.Add(new("Check for Updates Automatically", Action: Updates is { Running: true } running ? () => running.Automatic = !running.Automatic : null, IsOn: Updates is { Running: true, Automatic: true }));
        entries.Add(TrayEntry.Line);
        entries.Add(new("Quit somora", Action: () => OnQuit()));
        return entries;
    }

    private IEnumerable<TrayEntry> About(Device device)
    {
        yield return TrayEntry.Line;
        if (device.Pairing is { } pairing)
        {
            var state = pairing.IsPaused ? "paused" : device.Status is Device.State.Connected ? pairing.Level().Title().ToLowerInvariant() : "not connected";
            yield return new($"This PC for agents: {state}");
            if (device.Controlling is { } agent) yield return new($"{agent} uses the screen  (Ctrl+Alt+End stops it)");
            foreach (var deed in device.Deeds.TakeLast(5))
            {
                var command = deed.Command.ReplaceLineEndings(" ");
                yield return new($"    {deed.Agent}: {deed.Kind.Replace('-', ' ')} {(command.Length > 60 ? command[..60] : command)}");
            }
            yield return new(pairing.IsPaused ? "Allow Agent Access Again" : "Pause Agent Access", Action: () => _ = TogglePause(device));
            yield return new("This PC…", Action: () => OnDevice());
        }
        else yield return new("Use This PC with Agents…", Action: () => OnDevice());
        yield return new("Activity…", Action: () => OnActivity());
    }

    private async Task TogglePause(Device device)
    {
        if (device.Pairing is not { } pairing) return;
        device.Set(isPaused: !pairing.IsPaused);
        if (pairing.IsPaused) return;
        // Pausing does not reach what runs in the background: show it.
        await device.LookForLeft();
        if (!device.Remaining.IsEmpty) OnDevice();
    }

    private static string? Badge(IReadOnlyList<string> states) => states.Count == 0 ? null : string.Join(" · ", states);

    /// <summary>An agent's submenu: open what needs the person, then its recent sessions
    /// as on the desktop tile.</summary>
    private List<TrayEntry> Sessions(string agent, Monitor monitor)
    {
        // The session named here, not one worked out again at the click: a
        // reply arriving while the menu is open must not change it.
        TrayEntry Entry(string title, string session, string? badge = null) => new(title, badge, () => OnSession(new(agent, session)));

        var target = monitor.Activity.SessionToOpen(agent);
        var recent = monitor.Recent.GetValueOrDefault(agent) ?? [];
        var title = target == "main" ? "main" : recent.FirstOrDefault(s => s.Id == target)?.Title ?? target;
        var entries = new List<TrayEntry> { Entry($"Open {title}", target) };
        if (target != "main") entries.Add(Entry("Open main", "main"));
        var others = recent.Where(s => s.Id != target).ToList();
        if (others.Count > 0)
        {
            entries.Add(TrayEntry.Line);
            entries.Add(new("Recent sessions"));
            entries.AddRange(others.Select(s => Entry(s.Title, s.Id, Badge(monitor.Activity.States(agent, s.Id)))));
        }
        return entries;
    }
}
