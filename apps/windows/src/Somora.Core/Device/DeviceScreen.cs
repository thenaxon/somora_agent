using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using Somora.Core.Platform;

namespace Somora.Core;

/// <summary>A look, kept for the hands that follow it.</summary>
/// <param name="After">`hands` when it was taken.</param>
/// <param name="Follows">Taken by somora after a hand planned from this look: the agent's
/// addresses in that one still count, for what is still there.</param>
/// <param name="Find">Only elements with this text were asked for.</param>
internal sealed record ScreenSeen(long Look, CuaDriver.Window Window, CuaDriver.Look Cua, int After, long? Follows, string? Find);

/// <summary>The rules: what agents never see, when nothing is done, how looks are counted.
/// Cua does the seeing; one for the whole app.</summary>
internal sealed partial class DeviceScreen : IScreenAccess
{
    /// <summary>Programs in which Windows asks the person for a right, a password, Windows Hello
    /// or a decision, or that stand before the desktop. By the names of their files.</summary>
    public static readonly IReadOnlySet<string> AskingPrograms = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "consent", "CredentialUIBroker", "smartscreen", "LogonUI", "LockApp",
    };

    /// <summary>What an agent reads about a program that runs as administrator.</summary>
    public const string OutOfReachText = "That window belongs to a program that runs as administrator, and Windows lets no program without those rights use it. Only the person can. Nothing was sent.";

    /// <summary>Most elements in one look, shown text included.</summary>
    private const int MostElements = 250;
    private const int LookKept = 8;

    /// <summary>Everything below belongs to it. What runs in it waits without ConfigureAwait.</summary>
    private readonly Actor actor = new();
    public CuaDriver Cua { get; }
    private readonly PersonInput person;
    private readonly IScreenSystem system;
    private readonly Dictionary<string, long> looks = [];
    /// <summary>Counts stops: a look begun before one does not go on after it.</summary>
    private int stops;

    /// <summary>The looks a session may still use, by number, and the newest one of each window.</summary>
    private readonly Dictionary<string, SortedDictionary<long, ScreenSeen>> seen = [];
    private readonly Dictionary<string, Dictionary<long, long>> newest = [];
    /// <summary>Counts hands, and the last one of each session: a look is old once another
    /// session has used the screen after it.</summary>
    private int hands;
    private readonly Dictionary<string, int> lastHand = [];
    /// <summary>Who uses the screen now. Others still look; they do not act.</summary>
    private ScreenControl? control;
    private CancellationTokenSource? controlEnds;
    /// <summary>A hand at a time; the next waits until the last has really ended.</summary>
    private bool handBusy;
    private readonly Queue<TaskCompletionSource> handWaiting = [];
    /// <summary>Told who uses the screen, null when nobody does.</summary>
    private Action<string?> onControl = _ => { };
    /// <summary>Set by a stop; a new one after it.</summary>
    private Flag halted = new();
    /// <summary>Looks of a window under way, and windows a hand points into now.</summary>
    private readonly Dictionary<long, int> lookingAt = [];
    private readonly HashSet<long> pointsIn = [];
    /// <summary>Turns that let go: a hand of theirs still on its way takes nothing.</summary>
    private readonly List<string> endedTurns = [];

    private sealed record ScreenControl(ScreenWho Who, long Last);

    /// <param name="person">In place of the system's, in tests.</param>
    public DeviceScreen(CuaDriver cua, PersonInput? person = null, IScreenSystem? system = null)
    {
        Cua = cua;
        this.system = system ?? DevicePlatform.Current.Screen;
        this.person = person ?? this.system.Person;
    }

    /// <summary>`onControl` is called in order and must not wait.</summary>
    public Task Watch(Action<string?> onControl) => actor.Do(() => this.onControl = onControl);

    public Task<IReadOnlyList<ScreenWindow>> Windows(string? app, CancellationToken stopped) => actor.Run<IReadOnlyList<ScreenWindow>>(async () =>
    {
        var all = await Visible(stopped);
        var wanted = all.Where(w => string.IsNullOrEmpty(app) || w.App.Contains(app, StringComparison.CurrentCultureIgnoreCase));
        var front = all.Where(w => w.IsOnScreen).Max(w => w.Order);
        return [.. wanted.Select(w => new ScreenWindow(w.Id, w.App, w.Title, w.IsOnScreen && front is not null && w.Order == front ? true : null, w.IsOnScreen))];
    });

    public Task<(ScreenLook Look, byte[]? Picture)> Look(long id, string? find, bool picture, long maxEdge, string who, CancellationToken stopped) => actor.Run(async () =>
    {
        var stops = Check();
        var all = await Step(stops, stopped, () => Cua.Windows(stopped));
        var window = all.FirstOrDefault(w => w.Id == id) ?? throw new DeviceFailure("no-window", $"Window w{id} is closed.");
        if (IsHidden(window)) throw new DeviceFailure("protected");
        Validate(stops, stopped);
        // Not while a hand points into this window: its picture is the one Cua reads the points in.
        while (pointsIn.Contains(id))
        {
            await Task.Delay(20, stopped);
            Validate(stops, stopped);
        }
        // Hands after this moment may not be in what it sees.
        var handsThen = hands;
        lookingAt[id] = lookingAt.GetValueOrDefault(id) + 1;
        try
        {
            var isOutOfReach = system.IsOutOfReach(window.Pid);
            CuaDriver.Look seen;
            try { seen = await Step(stops, stopped, () => Cua.LookAt(window, find, picture, maxEdge, Session(who), stopped)); }
            catch (DeviceFailure e) when (e.Code == "failed" && isOutOfReach) { throw new DeviceFailure("not-here", OutOfReachText); }
            if (CuaDriver.Code(seen.Degraded) == "screen_locked") throw new DeviceFailure("locked");
            Validate(stops, stopped);
            string? noPicture = null;
            if (picture && seen.Picture is null)
            {
                var why = seen.PictureError ?? CuaDriver.Code(seen.Degraded);
                if (why is "px_window_not_found" or "px_capture_unavailable")
                {
                    // Gone, or Windows asking the person right now: then there is no picture
                    // until it is answered. A list that cannot be had changes nothing.
                    var now = all;
                    try { now = await Step(stops, stopped, () => Cua.Windows(stopped)); } catch (DeviceFailure e) when (e.Code == "failed") { }
                    if (now.All(w => w.Id != id)) throw new DeviceFailure("no-window", $"Window w{id} is closed.");
                    if (why == "px_capture_unavailable" && now.Any(w => w.IsOnScreen && IsAsking(w))) throw new DeviceFailure("macos-asks");
                }
                noPicture = $"Windows gave none{(why is null ? "" : $" ({why})")}.";
            }
            // Nothing leaves after a lock or a stop meanwhile.
            Validate(stops, stopped);
            var count = Keep(seen, window, who, find, after: handsThen);
            var elements = Listed(seen.Elements);
            var incomplete = Incomplete(seen) ?? (isOutOfReach ? "the program runs as administrator, and Windows shows little of it to others and lets none use it" : null);
            var look = new ScreenLook
            {
                Window = new(window.Id, window.App, seen.Title), Look = count,
                Elements = [.. elements.Take(MostElements)],
                Total = elements.Count,
                Truncated = elements.Count > MostElements || (seen.IsTruncated && incomplete is null),
                Incomplete = incomplete,
                Picture = seen.Picture is null ? null : new(seen.Width, seen.Height, seen.Mime),
                NoPicture = noPicture,
            };
            return (look, seen.Picture);
        }
        finally { lookingAt[id] = lookingAt.GetValueOrDefault(id, 1) - 1; }
    });

    /// <summary>Access was paused or narrowed: what is under way stops at its next step, and Cua
    /// ends. Counted first, so that nothing started before goes on once this has begun.</summary>
    public Task Stop() => actor.Run(async () =>
    {
        stops++;
        halted.Set();
        halted = new Flag();
        SetControl(null);
        await Cua.Stop();
    });

    public Task<ScreenOpened> Open(string? app, string? file, string? url, ScreenWho who, CancellationToken stopped) => actor.Run(() => Opening(app, file, url, who, stopped));
    public Task<(ScreenActed Acted, byte[]? Picture)> Act(ScreenAct act, ScreenWho who, CancellationToken stopped) => actor.Run(() => Acting(act, who, stopped));
    public Task<bool> Release(ScreenWho who, bool ended) => actor.Get(() => Releasing(who, ended));
    public Task EndControl() => actor.Do(() => SetControl(null));

    /// <summary>A look's number, kept with what it saw for the hands after it.</summary>
    private long Keep(CuaDriver.Look look, CuaDriver.Window window, string who, string? find, long? follows = null, int? after = null)
    {
        var count = looks[who] = looks.GetValueOrDefault(who) + 1;
        if (!seen.TryGetValue(who, out var mine)) seen[who] = mine = [];
        mine[count] = new ScreenSeen(count, window, look, after ?? hands, follows, find);
        // The last few are enough: only the newest of a window is used.
        while (mine.Count > LookKept) mine.Remove(mine.Keys.First());
        if (!newest.TryGetValue(who, out var last)) newest[who] = last = [];
        last[window.Id] = count;
        return count;
    }

    private static List<ScreenElement> Listed(IEnumerable<CuaDriver.Element> elements) =>
        [.. elements.Select(e => new ScreenElement(e.IsShown ? e.Parent ?? 0 : e.Index, e.Role, e.Label, e.Value, e.IsEnabled ? null : false, e.Depth, e.IsShown ? true : null))];

    private static string? Incomplete(CuaDriver.Look seen) => seen.CutShort switch
    {
        "timeout" => "the app took too long to describe this window",
        "app_lookup_timeout" => "the app is still starting or cannot be reached yet",
        "app_unresponsive" => "the app is not responding",
        _ => null,
    };

    // MARK: Rules

    /// <summary>Before Cua is asked anything. Gives the count of stops the work belongs to.</summary>
    private int Check()
    {
        if (person.IsLocked()) throw new DeviceFailure("locked");
        // On a screen of its own: Cua would wait for windows that take nothing meanwhile.
        if (person.IsAsked()) throw new DeviceFailure("macos-asks");
        return stops;
    }

    /// <summary>Still as it was when the work began: not locked, not stopped.</summary>
    private void Validate(int stops, CancellationToken stopped)
    {
        stopped.ThrowIfCancellationRequested();
        if (stops != this.stops) throw new DeviceFailure("stopped");
        Check();
    }

    /// <summary>One call to Cua, unless the work was stopped meanwhile.</summary>
    private async Task<T> Step<T>(int stops, CancellationToken stopped, Func<Task<T>> work)
    {
        stopped.ThrowIfCancellationRequested();
        if (stops != this.stops) throw new DeviceFailure("stopped");
        T result;
        try { result = await work(); }
        catch (CuaDriver.Failure failure)
        {
            // Ended by the stop: that is why.
            if (stops != this.stops) throw new DeviceFailure("stopped");
            throw new DeviceFailure("failed", failure.Message);
        }
        stopped.ThrowIfCancellationRequested();
        if (stops != this.stops) throw new DeviceFailure("stopped");
        return result;
    }

    private async Task<List<CuaDriver.Window>> Visible(CancellationToken stopped)
    {
        var stops = Check();
        var all = await Step(stops, stopped, () => Cua.Windows(stopped));
        Validate(stops, stopped);
        // In front first (Cua: higher is nearer), then the rest as Cua lists them.
        return [.. all.Where(IsForAgents).OrderByDescending(w => w.IsOnScreen ? w.Order ?? long.MinValue : long.MinValue)];
    }

    private bool IsForAgents(CuaDriver.Window window) => !IsHidden(window) && window.HasSize && !window.IsSystemMark;

    /// <summary>Never shown to agents: somora's own windows, from which an agent could change
    /// what it may do, and those in which Windows asks the person. A window whose program
    /// cannot be told is not shown either.</summary>
    public bool IsHidden(CuaDriver.Window window)
    {
        if (window.Pid == Environment.ProcessId) return true;
        if (system.Program(window.Pid) is not { } program) return true;
        if (ScreenRules.IsOurs(program.Path) || AskingPrograms.Contains(program.Name)) return true;
        // The page in somora's window: its menus and dropdowns are windows of WebView2.
        return program.Parent == Environment.ProcessId && program.Name.Equals("msedgewebview2", StringComparison.OrdinalIgnoreCase);
    }

    public bool IsAsking(CuaDriver.Window window) => IsAsking(window.Pid);

    private bool IsAsking(int pid) => system.Program(pid) is { } program && AskingPrograms.Contains(program.Name);

    /// <summary>Cua's name for one agent's session; says nothing about it.</summary>
    public static string Session(string who) => "s" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(who)).AsSpan(0, 8));

    /// <summary>Seconds since a moment (Stopwatch.GetTimestamp).</summary>
    private static double Since(long moment) => Stopwatch.GetElapsedTime(moment).TotalSeconds;
}
