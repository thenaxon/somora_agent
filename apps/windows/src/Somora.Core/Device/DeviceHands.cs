using System.Diagnostics;
using System.Globalization;
using System.Text;
using Somora.Core.Platform;

namespace Somora.Core;

// What agents do with the windows here: open programs and use their windows, one hand at a
// time, as long as their turn has the screen. Every rule of it is here; Cua only carries
// out the hand.
internal sealed partial class DeviceScreen
{
    private static readonly HashSet<string> settable = ["AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField", "AXComboBox", "AXSlider", "AXIncrementor"];
    private const int Piece = 100;
    private const int ChangedShown = 40;
    private const double QuietFor = 3;
    /// <summary>Control ends this long after the last hand.</summary>
    private static readonly TimeSpan controlLimit = TimeSpan.FromSeconds(300);

    // MARK: Opening

    private async Task<ScreenOpened> Opening(string? app, string? file, string? url, ScreenWho who, CancellationToken stopped)
    {
        var stops = Check();
        TakeControl(who, stopped);
        await TakeHand();
        try
        {
            Validate(stops, stopped);
            string? target = null;
            if (file is not null)
            {
                target = file == "~" || file.StartsWith("~/", StringComparison.Ordinal) || file.StartsWith("~\\", StringComparison.Ordinal) ? DeviceInfo.HomeFolder + file[1..] : file;
                if (!Path.Exists(target)) throw new DeviceFailure("ENOENT", $"No such file: {file}");
                target = Path.GetFullPath(target);
            }
            if (url is not null)
            {
                // Web addresses only: other kinds open settings and programs of their own.
                if (!ScreenRules.IsWebAddress(url)) throw new DeviceFailure("not-here", "Only web addresses (http, https) are opened this way.");
                target = url;
            }
            var kind = CuaDriver.ProgramKind.Name;
            string? opener = null;
            if (!string.IsNullOrEmpty(app))
            {
                kind = ScreenRules.KindOf(app);
                // Windows would open "ms-settings:" or an address given as a program, too.
                if (kind == CuaDriver.ProgramKind.Name && app.Contains(':')) throw new DeviceFailure("not-here", "Only web addresses (http, https) are opened this way.");
                if (ScreenRules.IsOurs(app)) throw new DeviceFailure("protected");
            }
            else
            {
                app = null;
                if (target is null) throw new DeviceFailure("bad-request", "Nothing to open was given.");
                opener = system.Opener(target) ?? throw new DeviceFailure("no-app", "No program on this PC opens that.");
                if (ScreenRules.IsOurs(opener)) throw new DeviceFailure("protected");
            }
            // Starting a program can take the focus, whatever Cua tries.
            await Quiet(stops, stopped);
            Holds(who);
            var earlier = person.FocusNow();
            var started = Stopwatch.GetTimestamp();
            var launched = await Step(stops, stopped, () => Cua.Launch(app, kind, target, stopped));
            HandDone(who);
            // It took the focus after all, at once or a moment later: back to what the person had.
            var tookFocus = await GiveFocusBack(earlier, null, null, started, stops, stopped);
            // Its windows only: somora's own and those where Windows asks are never shown,
            // whatever opened them.
            var windows = launched.Windows.Where(IsForAgents).Select(Named).ToList();
            var name = windows.Select(w => w.App).FirstOrDefault(a => a.Length > 0) ?? (system.Program(launched.Pid)?.Name ?? (app is not null ? ScreenProgram.NameOf(app) : ScreenProgram.NameOf(opener!)));
            // A program that runs says nothing of the file or address it was given: that is
            // only on its way.
            return new ScreenOpened(launched.IsRunning && launched.Pid != 0 && target is null ? "done" : "sent", name, [.. windows.Select(Shown)], tookFocus);
        }
        finally { GiveHand(); }
    }

    /// <summary>Cua leaves the program out where it lists the windows of the one it opened.</summary>
    private CuaDriver.Window Named(CuaDriver.Window window) =>
        window.App.Length > 0 || system.Program(window.Pid) is not { } program ? window : window with { App = CuaDriver.AppName(program.Path, window.Title) };

    private static ScreenWindow Shown(CuaDriver.Window w) => new(w.Id, w.App, w.Title, null, w.IsOnScreen);

    // MARK: Acting

    private async Task<(ScreenActed, byte[]?)> Acting(ScreenAct act, ScreenWho who, CancellationToken stopped)
    {
        CuaDriver.Session.Value = Session(who.Key);
        var stops = Check();
        TakeControl(who, stopped);
        await TakeHand();
        ScreenPlan? pointing = null;
        try
        {
            Validate(stops, stopped);
            Holds(who);
            var all = await Step(stops, stopped, () => Cua.Windows(stopped));
            var window = all.FirstOrDefault(w => w.Id == act.Window) ?? throw new DeviceFailure("no-window", $"Window w{act.Window} is closed.");
            if (IsHidden(window)) throw new DeviceFailure("protected");
            // Before anything is tried: Windows drops what is sent there without a word.
            if (system.IsOutOfReach(window.Pid)) throw new DeviceFailure("not-here", OutOfReachText);
            var (before, rows) = await Planned(act, window, who);
            var plan = PlanFor(act, before, rows, window);
            // In the program the person works in, a hand in the background can still move its
            // focus to the agent's window (Chrome, a new tab): only while they pause.
            var samePerson = !plan.Front && person.Front() == window.Pid;
            if (plan.NeedsQuiet || samePerson) await Quiet(stops, stopped, samePerson ? window.App : null);
            Holds(who);
            var points = new ScreenPoints();
            // Cua reads points in its last picture of the window: no other look of it may
            // come between.
            if (plan.UsesPoints)
            {
                await Pointing(window.Id);
                pointing = plan;
                points = await PointsNow(act, before, plan, window, who, stops, stopped);
                Holds(who);
            }
            ScreenActed result;
            bool isUnsure;
            try { (result, isUnsure) = await Carry(act, plan, window, before, points, who, stops, stopped); }
            catch (DeviceFailure failure) when (failure.Code is "cut-short" or "person-stepped-in" or "stopped")
            {
                // Some of it may have gone: looks from before are old for others.
                HandDone(who);
                throw;
            }
            // Nothing was sent: the window is as it was, and so are the addresses.
            if (result.Outcome == "refused") return result.Why == CuaDriver.OutOfReach ? throw new DeviceFailure("not-here", OutOfReachText) : (result, null);
            HandDone(who);
            // Sent: whatever comes now is no reason to say nothing happened.
            var after = new ScreenAfter();
            try
            {
                Validate(stops, stopped);
                // What the window shows now, against what the hand was planned from.
                var now = await Afterwards(act, window, before, who, stops, all, stopped);
                // Locked meanwhile: nothing of the window leaves.
                Validate(stops, stopped);
                after = now;
                if (after.Look is null && after.Closed != true) result = result with { Incomplete = "the window could not be looked at after this" };
            }
            catch (DeviceFailure failure) { result = result with { Incomplete = $"the window could not be looked at after this: {ScreenRules.AfterwardsWhy.GetValueOrDefault(failure.Code, failure.Code)}" }; }
            catch (OperationCanceledException) { result = result with { Incomplete = "the window could not be looked at after this" }; }
            result = result with { Look = after.Look, Changed = after.Changed, Removed = after.Removed, Closed = after.Closed, Opened = after.Opened, Picture = after.Picture, Incomplete = after.Incomplete ?? result.Incomplete };
            IReadOnlyList<CuaDriver.Element> earlier = before?.Cua.Elements ?? [];
            if (act.Verb == "select")
            {
                // The dropdown shows exactly that, or it is not done.
                var shows = after.ValueOf(plan.Element, earlier);
                result = result with { Shows = shows, Outcome = shows is not null && shows == act.Value ? "done" : "sent" };
            }
            else if (act.Verb == "set" && plan.Element?.Role != "AXSecureTextField")
            {
                // The element shows the value, or it is not done: some programs take a value
                // and show nothing of it. A change elsewhere in the window proves nothing here.
                var shown = after.Shown(plan.Element, earlier);
                if (shown is not null && ScreenRules.Shows(shown.Value ?? "", act.Value ?? "", shown.Label, shown.Role is "AXSlider" or "AXIncrementor")) result = result with { Outcome = "done" };
                else if (shown is not null) result = result with { Outcome = "sent", NotShown = true, Shows = shown.Value ?? "" };
                else result = result with { Outcome = "sent" };
            }
            else if (act.Verb != "set" && result.Outcome == "sent" && isUnsure && after.HasChanged && before is { Cua.IsComplete: true } && after.IsComplete)
            {
                // Cua could not tell; the window, looked at whole before and after, shows that
                // something came of it.
                result = result with { Outcome = "done" };
            }
            return (result, after.PictureData);
        }
        finally
        {
            if (pointing is not null) Pointed(act.Window);
            GiveHand();
        }
    }

    /// <summary>The look the hand comes from: this session's newest of the window, from the Cua
    /// that runs now, with nobody else's hand since. An address from an earlier look counts
    /// when only somora looked since, after this session's own hands, and its element is
    /// still there. Gives the rows of the addresses in that newest look.</summary>
    private async Task<(ScreenSeen?, Dictionary<string, long>)> Planned(ScreenAct act, CuaDriver.Window window, ScreenWho who)
    {
        var addresses = new[] { act.Element, act.To }.OfType<string>().ToList();
        var usesPoint = act.X is not null || act.ToX is not null;
        var mine = seen.GetValueOrDefault(who.Key);
        var record = newest.GetValueOrDefault(who.Key) is { } last && last.TryGetValue(window.Id, out var number) ? mine?.GetValueOrDefault(number) : null;
        var rows = new Dictionary<string, long>();
        if (addresses.Count == 0 && !usesPoint) return (record, rows);
        if (record is null) throw addresses.Count > 0 ? new DeviceFailure("stale", $"[{addresses[0]}]") : new DeviceFailure("no-look", $"Look at window w{window.Id} first.");
        var from = record.Look;
        foreach (var address in addresses)
        {
            if (ScreenRules.Address(address) is not var (look, index)) throw new DeviceFailure("bad-request", $"{address} is no address; they look like 7.12.");
            rows[address] = Translated(index, look, record.Look, who) ?? throw new DeviceFailure("stale", $"[{address}]");
            from = Math.Min(from, look);
        }
        var label = addresses.Count > 0 ? $"[{addresses[0]}]" : $"look {record.Look}";
        if (await Cua.Run != record.Cua.Run) throw new DeviceFailure("stale", label);
        var since = mine!.GetValueOrDefault(from)?.After ?? record.After;
        if (lastHand.Any(h => h.Key != who.Key && h.Value > since)) throw new DeviceFailure("stale", label);
        return (record, rows);
    }

    /// <summary>An element of an earlier look, found in a later one that somora took after hands:
    /// the same kind, name and depth, at the same place among those like it. Null when it is
    /// gone or a look of the agent's own came between.</summary>
    private long? Translated(long row, long from, long to, ScreenWho who)
    {
        if (seen.GetValueOrDefault(who.Key) is not { } mine) return null;
        var chain = new Stack<ScreenSeen>();
        for (var at = to; at != from;)
        {
            if (mine.GetValueOrDefault(at) is not { Follows: { } earlier } record) return null;
            chain.Push(record);
            at = earlier;
        }
        if (mine.GetValueOrDefault(from) is not { } current || !current.Cua.Elements.Any(e => !e.IsShown && e.Index == row)) return null;
        var index = row;
        foreach (var next in chain)
        {
            var usable = current.Cua.Elements.Where(e => !e.IsShown).ToList();
            if (usable.Find(e => e.Index == index) is not { } element) return null;
            var key = ScreenRules.SameKey(element);
            var alike = usable.FindAll(e => ScreenRules.SameKey(e) == key);
            var place = alike.FindIndex(e => e.Index == index);
            var there = next.Cua.Elements.Where(e => !e.IsShown && ScreenRules.SameKey(e) == key).ToList();
            // Of two alike, one gone: which one is not known.
            if (alike.Count != there.Count) return null;
            index = there[place].Index;
            current = next;
        }
        return index;
    }

    // MARK: The plan

    /// <param name="Front">The window comes forward for this hand.</param>
    /// <param name="NeedsQuiet">The person must have stopped first.</param>
    private sealed record ScreenPlan(CuaDriver.Element? Element, CuaDriver.Token? Token, CuaDriver.Element? ToElement, bool Front, bool NeedsQuiet, bool UsesPoints)
    {
        public IReadOnlyList<string> Modifiers { get; init; } = [];
        public string Key { get; init; } = "";
    }

    /// <summary>What the hand needs, checked before anything is sent.</summary>
    private ScreenPlan PlanFor(ScreenAct act, ScreenSeen? before, Dictionary<string, long> rows, CuaDriver.Window window)
    {
        CuaDriver.Element? ElementAt(string? address)
        {
            if (address is null) return null;
            return (rows.TryGetValue(address, out var row) ? before?.Cua.Elements.FirstOrDefault(e => !e.IsShown && e.Index == row) : null) ?? throw new DeviceFailure("no-element", $"[{address}]");
        }
        var found = ElementAt(act.Element);
        var usesPoints = act.X is not null || act.Y is not null || act.ToX is not null || act.ToY is not null || act.Verb == "drag";
        var plan = new ScreenPlan(
            // With points Cua is looked at afresh first, which ends this look's names.
            found, usesPoints || found is null || before?.Cua.Snapshot is not { } snapshot ? null : new CuaDriver.Token(snapshot, found.Index),
            ElementAt(act.To), act.Front, act.Front, usesPoints);
        if (act.X is null != act.Y is null || act.ToX is null != act.ToY is null) throw new DeviceFailure("bad-request", "A point needs both x and y.");
        if ((found is not null && act.X is not null) || (act.To is not null && act.ToX is not null)) throw new DeviceFailure("bad-request", "Give an element or a point, not both.");
        if (act.Verb != "drag" && (act.To is not null || act.ToX is not null)) throw new DeviceFailure("bad-request", "Only drag has an end.");
        if (found is not null && plan.Token is null && !usesPoints) throw new DeviceFailure("stale", $"[{act.Element}]");
        var program = system.Program(window.Pid)?.Name;
        bool Is(string name) => name.Equals(program, StringComparison.OrdinalIgnoreCase);
        switch (act.Verb)
        {
            case "click" or "double_click" or "right_click":
                if (found is null && act.X is null) throw new DeviceFailure("bad-request", $"{act.Verb} needs an element or a point.");
                return plan;
            case "type":
                if (string.IsNullOrEmpty(act.Text)) throw new DeviceFailure("bad-request", "type needs text.");
                // Measured on a Mac: Chrome takes emoji only in front.
                return Is("chrome") && ScreenRules.HasEmoji(act.Text) ? plan with { Front = true, NeedsQuiet = true } : plan;
            case "set":
                if (found is null || plan.Token is null || act.Value is null) throw new DeviceFailure("bad-request", "set needs an element and a value.");
                // Names of files and the choice in dropdowns go on ways of their own.
                if (!settable.Contains(found.Role)) throw new DeviceFailure("not-here", "set works on text fields and sliders; for a dropdown use select, for anything else click and type.");
                if (Is("explorer")) throw new DeviceFailure("not-here", "set does not work in File Explorer; click and type there.");
                // It goes to the element itself, never to the front.
                return plan with { Front = false, NeedsQuiet = false };
            case "select":
                if (found is null || plan.Token is null || string.IsNullOrEmpty(act.Value)) throw new DeviceFailure("bad-request", "select needs a dropdown and a value.");
                // A web page's menu gets the name key by key, in one Cua batch of at most 64
                // steps (click and Return included).
                if (found.InWeb && Characters.Count(act.Value) > 60) throw new DeviceFailure("bad-request", "select in a web page takes an entry's name of at most 60 characters.");
                if (found.Role != "AXPopUpButton") throw new DeviceFailure("not-here", $"select works on dropdowns; this is a {found.Role.Replace("AX", "", StringComparison.Ordinal)}.");
                // Measured on a Mac: chosen in front, it arrives; in the background, not.
                return plan with { Front = true, NeedsQuiet = true };
            case "press":
                if (act.Keys is null || ScreenRules.Keys(act.Keys) is not var (key, modifiers)) throw new DeviceFailure("bad-request", "press needs keys like \"return\" or \"ctrl+s\".");
                return plan with { Key = key, Modifiers = modifiers };
            case "scroll":
                if (act.Direction is not ("up" or "down" or "left" or "right")) throw new DeviceFailure("bad-request", "scroll needs a direction: up, down, left or right.");
                return plan;
            case "drag":
                if ((found is null && act.X is null) || (plan.ToElement is null && act.ToX is null)) throw new DeviceFailure("bad-request", "drag needs where it starts and where it ends.");
                return plan;
            case "menu":
                if (act.Menu is not { Count: > 0 and <= 16 }) throw new DeviceFailure("bad-request", "menu needs a path like File > Save.");
                // A menu can take the focus even when it does not come forward.
                return plan with { NeedsQuiet = true };
            default:
                throw UnknownHand(act.Verb);
        }
    }

    private static DeviceFailure UnknownHand(string verb) => new("unknown-operation", $"This version of the somora app does not know the hand '{verb}'.");

    // MARK: Points

    /// <summary>Points of a hand: in pixels of Cua's picture, and on the screen.</summary>
    private readonly record struct ScreenPoints(CuaDriver.Point? From, CuaDriver.Point? To, CuaDriver.Point? FromOnScreen, CuaDriver.Point? ToOnScreen);

    /// <summary>Points in pixels of a picture Cua takes now, in the size of the look's: the agent
    /// pointed into that one. A window that changed its size since is looked at again first.</summary>
    private async Task<ScreenPoints> PointsNow(ScreenAct act, ScreenSeen? before, ScreenPlan plan, CuaDriver.Window window, ScreenWho who, int stops, CancellationToken stopped)
    {
        // The agent points into the last picture it got: somora's looks after its hands may
        // have come without one.
        var pictured = before;
        while (pictured is { Cua.Width: 0, Follows: { } earlier }) pictured = seen.GetValueOrDefault(who.Key)?.GetValueOrDefault(earlier);
        if (pictured is not { Cua: { Bounds: { } bounds, Width: > 0, Height: > 0 } picture } look) throw new DeviceFailure("no-look", $"Look at window w{window.Id} with its picture first.");
        var now = await Step(stops, stopped, () => Cua.LookAt(window, null, true, Math.Max(picture.Width, picture.Height), Session(who.Key), stopped));
        if (now.Bounds is not { } nowBounds || Math.Abs(now.Width - picture.Width) > 1 || Math.Abs(now.Height - picture.Height) > 1 || Math.Abs(nowBounds.Width - bounds.Width) >= 1 || Math.Abs(nowBounds.Height - bounds.Height) >= 1) throw new DeviceFailure("stale", $"look {look.Look}");
        var perPoint = picture.Width / bounds.Width;
        CuaDriver.Point? PointOf(double? x, double? y, CuaDriver.Element? element)
        {
            if (x is { } atX && y is { } atY)
            {
                if (!(atX >= 0 && atY >= 0 && atX < picture.Width && atY < picture.Height)) throw new DeviceFailure("outside", string.Create(CultureInfo.InvariantCulture, $"{Math.Truncate(atX):0},{Math.Truncate(atY):0} is outside the picture ({picture.Width}x{picture.Height})."));
                return new(atX, atY);
            }
            // Elements come from the look just taken: where the window is now.
            return element?.Frame is { } frame ? new((frame.Middle.X - nowBounds.X) * perPoint, (frame.Middle.Y - nowBounds.Y) * perPoint) : null;
        }
        // Elements where they are now, not where they were at the look.
        CuaDriver.Element? Fresh(CuaDriver.Element? e) => e is null ? null : ScreenRules.Same(e, picture.Elements, now.Elements) ?? throw new DeviceFailure("stale", $"look {look.Look}");
        var from = PointOf(act.X, act.Y, act.Verb == "drag" ? Fresh(plan.Element) : null);
        var to = PointOf(act.ToX, act.ToY, Fresh(plan.ToElement));
        if (act.Verb == "drag" && (from is null || to is null)) throw new DeviceFailure("no-element", "That element has no place in the window to drag from or to.");
        // Where they are on the screen, by the window as it is now.
        var perPixel = nowBounds.Width / Math.Max(now.Width, 1);
        CuaDriver.Point? Place(CuaDriver.Point? p) => p is { } at ? new(nowBounds.X + at.X * perPixel, nowBounds.Y + at.Y * perPixel) : null;
        return new(from, to, Place(from), Place(to));
    }

    // MARK: Carrying it out

    private async Task<(ScreenActed, bool IsUnsure)> Carry(ScreenAct act, ScreenPlan plan, CuaDriver.Window window, ScreenSeen? before, ScreenPoints points, ScreenWho who, int stops, CancellationToken stopped)
    {
        var length = Characters.Count(act.Text ?? "");
        long? arrived = null, of = null;
        CuaDriver.Outcome outcome;
        string? tookFocus = null;
        // A point clicked in front must be in this window, and the window on top there.
        var pointInFront = plan.Front && points.From is not null && act.Verb != "drag";
        if (act.Verb == "select" || pointInFront || (act.Verb == "drag" && plan.Front) || (act.Verb == "type" && plan.Front && length > Piece))
        {
            outcome = await InFront(window, stops, stopped, async settledAt =>
            {
                if (points.FromOnScreen is { } start) OnTop(window, start);
                if (act.Verb == "drag" && points.ToOnScreen is { } end) OnTop(window, end);
                switch (act.Verb)
                {
                    case "select" when plan.Element is { InWeb: true } wanted:
                        return await SelectInWeb(act, wanted, window, before, settledAt, who, stops, stopped);
                    case "select":
                        return await Guarded(stops, stopped, false, () => Cua.Set(window, plan.Token!, act.Value ?? ""));
                    case "type":
                        (var last, arrived) = await TypeInPieces(act.Text ?? "", window, plan.Token, points.From, true, stops, who, stopped);
                        return last;
                    default:
                        return await Hand(act, plan, window, points, true, stops, stopped);
                }
            });
        }
        else
        {
            // In the background a program may still take the keyboard focus, at once or a
            // moment later (a new tab's address bar, a menu).
            var earlier = plan.Front ? null : person.FocusNow();
            var started = Stopwatch.GetTimestamp();
            if (act.Verb == "type") (outcome, arrived) = await TypeInPieces(act.Text ?? "", window, plan.Token, points.From, plan.Front, stops, who, stopped);
            else outcome = await Hand(act, plan, window, points, plan.Front, stops, stopped);
            if (!plan.Front && outcome.Effect != CuaDriver.Effect.Refused) tookFocus = await GiveFocusBack(earlier, window.Pid, window.Id, started, stops, stopped);
        }
        if (act.Verb == "type")
        {
            of = length;
            // From the pieces; null: not known.
            arrived = outcome.Effect == CuaDriver.Effect.Confirmed ? of : outcome.Effect == CuaDriver.Effect.Refused ? arrived ?? 0 : arrived;
        }
        var result = ScreenRules.Result(outcome, window.App, arrived, of);
        var cursorAtStart = act.Verb == "type" && plan.Token is not null && outcome.Effect != CuaDriver.Effect.Refused ? true : (bool?)null;
        return (result with { Front = plan.Front || result.Front, TookFocus = tookFocus, CursorAtStart = cursorAtStart }, outcome.Effect is CuaDriver.Effect.Unverifiable or CuaDriver.Effect.SuspectedNoop);
    }

    /// <summary>A web page's dropdown: looked at again now that it is in front, then clicked, its
    /// entry typed, Return, in one go.</summary>
    private async Task<CuaDriver.Outcome> SelectInWeb(ScreenAct act, CuaDriver.Element wanted, CuaDriver.Window window, ScreenSeen? before, long settledAt, ScreenWho who, int stops, CancellationToken stopped)
    {
        if (before is null) throw new DeviceFailure("bad-request", "select needs a dropdown and a value.");
        // No other look of the window between this one and the click.
        await Pointing(window.Id);
        try
        {
            var fresh = await Step(stops, stopped, () => Cua.LookAt(window, null, true, 0, Session(who.Key), stopped));
            if (ScreenRules.Same(wanted, before.Cua.Elements, fresh.Elements) is not { InWeb: true, Role: "AXPopUpButton", Frame: { } frame } now || fresh is not { Bounds: { Width: > 0 } bounds, Width: > 0 }) throw new DeviceFailure("stale", $"look {before.Look}");
            // A click on a disabled one opens nothing; the keys after it would go elsewhere on
            // the page.
            if (!now.IsEnabled) throw new DeviceFailure("not-here", "That dropdown is disabled now.");
            OnTop(window, frame.Middle);
            PersonStill(settledAt);
            // The turn may have let go while it looked.
            Holds(who);
            var perPoint = fresh.Width / bounds.Width;
            var point = new CuaDriver.Point((frame.Middle.X - bounds.X) * perPoint, (frame.Middle.Y - bounds.Y) * perPoint);
            return await Guarded(stops, stopped, false, () => Cua.ChooseInWeb(window, point, act.Value ?? ""));
        }
        finally { Pointed(window.Id); }
    }

    /// <summary>After a hand in the background: whether the program took the keyboard focus from
    /// the person, at once or a moment later. Then what they had comes to the front again,
    /// unless they clicked meanwhile. "back", "kept" (giving it back failed) or null.</summary>
    /// <param name="pid">The program the hand went to; null for whatever an opened file or
    /// program brought up, which Windows does not always tell.</param>
    /// <param name="window">The one the hand went to.</param>
    private async Task<string?> GiveFocusBack(PersonFocus? before, int? pid, long? window, long started, int stops, CancellationToken stopped)
    {
        // The person was in that window, or that program, already: nothing to take.
        if (before is not { } earlier) return null;
        if (pid == earlier.Pid && (window is null || earlier.Window is null || earlier.Window == window)) return null;
        // Theirs again: the program, and the window when it is known.
        bool IsTheirs(PersonFocus? now) => now?.Pid == earlier.Pid && (earlier.Window is null || now.Window == earlier.Window);
        bool Took(PersonFocus? now) => now is not null && (pid is null
            // Not what asks the person something: that must stay in front.
            ? !IsTheirs(now) && !IsAsking(now.Pid)
            : now.Pid == pid && (earlier.Pid != pid || now.Window == window));
        string? said = null;
        // At once and a moment later: some take it twice.
        foreach (var wait in new[] { TimeSpan.Zero, ScreenRules.FocusSettles })
        {
            if (wait > TimeSpan.Zero) await Task.Delay(wait);
            // Agents stopped meanwhile: Cua is not started again for this.
            if (stops != this.stops || stopped.IsCancellationRequested) return said;
            if (!Took(person.FocusNow())) continue;
            // A click of the person's own since the hand: theirs.
            if (person.Clicked() < Since(started)) return said;
            await ToFront(earlier.Pid, earlier.Window, halted);
            // Cua may refuse it, the program take it again: only the person's window with the
            // focus a moment later is back.
            await Task.Delay(ScreenRules.FocusStays);
            said = IsTheirs(person.FocusNow()) ? "back" : "kept";
        }
        return said;
    }

    /// <summary>What was in front, again. That it fails is no reason to say anything else about
    /// the hand. After a stop (`halt`) it does not start Cua for it.</summary>
    private async Task ToFront(int pid, long? window, Flag halt)
    {
        CuaDriver.Halt.Value = halt;
        try { await Cua.ToFront(pid, window); } catch (CuaDriver.Failure) { }
    }

    /// <summary>One hand, as it is: no steps of its own.</summary>
    private Task<CuaDriver.Outcome> Hand(ScreenAct act, ScreenPlan plan, CuaDriver.Window window, ScreenPoints points, bool front, int stops, CancellationToken stopped)
    {
        var token = plan.Token;
        switch (act.Verb)
        {
            case "click" or "double_click" or "right_click":
                return Guarded(stops, stopped, false, () => Cua.Press(window, token, points.From, act.Verb == "right_click" ? "right" : "left", act.Verb == "double_click" ? 2 : 1, front));
            case "set":
                return Guarded(stops, stopped, false, () => Cua.Set(window, token!, act.Value ?? ""));
            case "press":
                return Guarded(stops, stopped, plan.Modifiers.Count > 0, () => Cua.Key(window, token, plan.Key, plan.Modifiers, front));
            case "scroll":
                return Guarded(stops, stopped, false, () => Cua.Scroll(window, token, points.From, act.Direction ?? "down", Math.Clamp(act.Amount ?? 3, 1, 50), front));
            case "drag":
                if (points is not { From: { } from, To: { } to }) throw new DeviceFailure("bad-request", "drag needs where it starts and where it ends.");
                return Guarded(stops, stopped, true, () => Cua.Drag(window, from, to, front));
            case "menu":
                return Guarded(stops, stopped, false, () => Cua.Menu(window, act.Menu ?? [], front));
            default:
                throw UnknownHand(act.Verb);
        }
    }

    /// <summary>Longer text goes in pieces, so that a stop holds it between two.
    ///
    /// The count is null when it is not known: Cua says how many keys went only when it typed
    /// into an element (measured 0.79.3 on a Mac), and keys sent are not keys that arrived.</summary>
    private async Task<(CuaDriver.Outcome, long?)> TypeInPieces(string text, CuaDriver.Window window, CuaDriver.Token? token, CuaDriver.Point? point, bool front, int stops, ScreenWho who, CancellationToken stopped)
    {
        var characters = Characters.Of(text).ToList();
        long? arrived = 0;
        var sent = 0;
        var last = new CuaDriver.Outcome(CuaDriver.Effect.Refused, "refused");
        // Into an element Cua writes through UI Automation, at once, and the field's cursor is
        // at its start afterwards: a second piece without the element would land there.
        var piece = token is null ? Piece : Math.Max(characters.Count, 1);
        while (sent < characters.Count)
        {
            var part = characters.GetRange(sent, Math.Min(piece, characters.Count - sent));
            // After the first piece the field has the focus; the element is not needed again.
            var isFirst = sent == 0;
            var outcome = await Guarded(stops, stopped, false, () => Cua.Type(window, isFirst ? token : null, isFirst ? point : null, string.Concat(part), front));
            var ended = Stopwatch.GetTimestamp();
            // Pieces went before: sent, as far as they got.
            if (outcome.Effect == CuaDriver.Effect.Refused) return (isFirst ? outcome : new(CuaDriver.Effect.Partial, outcome.Code, IsFront: front), arrived);
            if (outcome.Effect == CuaDriver.Effect.Confirmed) arrived += part.Count;
            else arrived = outcome.Delivered is { } delivered ? arrived + delivered : null;
            sent += part.Count;
            last = outcome;
            if (sent == characters.Count) break;
            // Cua failed under it: the next piece would go elsewhere.
            if (outcome.Code == "failed") return (new(CuaDriver.Effect.Partial, "failed", IsFront: front), arrived);
            try
            {
                Validate(stops, stopped);
                Holds(who);
                // In front, keys typed by the person would land in the text.
                if (front) PersonStill(ended);
            }
            catch (Exception e) when (e is DeviceFailure or OperationCanceledException)
            {
                throw new DeviceFailure("cut-short", arrived is { } known ? $"{known} of {characters.Count} characters arrived." : $"{sent} of {characters.Count} characters were sent.");
            }
        }
        if (characters.Count > Piece && last.Effect == CuaDriver.Effect.Confirmed && (arrived ?? 0) < characters.Count) last = last with { Effect = CuaDriver.Effect.Partial };
        return (last, arrived);
    }

    // MARK: In front

    /// <summary>The window comes forward for the work and the program that was in front goes back
    /// after it, unless the person chose another meanwhile.</summary>
    private async Task<CuaDriver.Outcome> InFront(CuaDriver.Window window, int stops, CancellationToken stopped, Func<long, Task<CuaDriver.Outcome>> work)
    {
        var front = person.Front();
        // Its window too: Cua would take any of the program's on Windows.
        var earlier = front is { } pid && person.FocusNow() is { } focus && focus.Pid == pid ? focus : front is { } only ? new PersonFocus(only, null) : null;
        var raised = await Guarded(stops, stopped, false, () => Cua.ToFront(window));
        if (raised.Effect == CuaDriver.Effect.Refused || raised.Code == "failed") return raised;
        var settled = Stopwatch.GetTimestamp();
        var halt = halted;
        try
        {
            PersonStill(settled);
            return await work(settled);
        }
        finally
        {
            // Back, before the next hand: unless the person chose another meanwhile.
            if (earlier is not null && earlier.Pid != window.Pid && person.Front() == window.Pid) await ToFront(earlier.Pid, earlier.Window, halt);
        }
    }

    /// <summary>The person touched nothing since then; else the hand stops there.</summary>
    private void PersonStill(long since)
    {
        var quietFor = person.Idle();
        // A little slack: the last own step may have ended a moment before the clock was read.
        if (quietFor + 0.05 < Since(since)) throw new DeviceFailure("person-stepped-in");
    }

    /// <summary>The point is in the window, and the window is on top there.</summary>
    private void OnTop(CuaDriver.Window window, CuaDriver.Point point)
    {
        if (person.TopWindow(point.X, point.Y) != window.Id) throw new DeviceFailure("covered", "Another window is on top there.");
    }

    // MARK: Afterwards

    private sealed record ScreenAfter
    {
        public long? Look { get; init; }
        public IReadOnlyList<ScreenElement>? Changed { get; init; }
        public long? Removed { get; init; }
        public bool? Closed { get; init; }
        public IReadOnlyList<ScreenWindow>? Opened { get; init; }
        public ScreenLook.PictureSize? Picture { get; init; }
        public byte[]? PictureData { get; init; }
        public string? Incomplete { get; init; }
        public IReadOnlyList<CuaDriver.Element> Elements { get; init; } = [];
        /// <summary>The look after it saw the whole window.</summary>
        public bool IsComplete { get; init; }
        public bool HasChanged => Closed == true || Opened is { Count: > 0 } || Changed is { Count: > 0 } || Removed > 0;

        /// <summary>A dropdown's value afterwards: the same element, found again without doubt.</summary>
        public string? ValueOf(CuaDriver.Element? element, IReadOnlyList<CuaDriver.Element> before) => element is null ? null : ScreenRules.Same(element, before, Elements)?.Value;

        /// <summary>An element afterwards, for what it shows: found again without doubt, or else the
        /// only one of its kind and depth at the same place and size. A text area may name
        /// itself after its text, so its name says nothing here.</summary>
        public CuaDriver.Element? Shown(CuaDriver.Element? element, IReadOnlyList<CuaDriver.Element> before)
        {
            if (element is null) return null;
            if (ScreenRules.Same(element, before, Elements) is { } found) return found;
            if (element.Frame is not { } frame) return null;
            var there = Elements.Where(e => !e.IsShown && e.Role == element.Role && e.Depth == element.Depth && e.Frame == frame).ToList();
            return there.Count == 1 ? there[0] : null;
        }
    }

    /// <summary>The window after a hand: a new look, and what differs from the one the hand was
    /// planned from.</summary>
    private async Task<ScreenAfter> Afterwards(ScreenAct act, CuaDriver.Window window, ScreenSeen? before, ScreenWho who, int stops, IReadOnlyList<CuaDriver.Window> all, CancellationToken stopped)
    {
        var after = new ScreenAfter();
        if (await Try(() => Cua.Windows(stopped)) is not { } now) return after;
        var known = all.Select(w => w.Id).ToHashSet();
        var opened = now.Where(w => w.Pid == window.Pid && !known.Contains(w.Id) && IsForAgents(w)).Select(Shown).ToList();
        if (opened.Count > 0) after = after with { Opened = opened };
        if (now.FirstOrDefault(w => w.Id == window.Id) is not { } still) return after with { Closed = true };
        var handsThen = hands;
        Task<CuaDriver.Look?> Again() => Try(() => Cua.LookAt(still, before?.Find, act.Picture, act.MaxEdge, Session(who.Key), stopped));
        if (await Again() is not { } seen) return after;
        // Most of it gone: a page still building after the hand. Once more, a little later.
        if (before?.Cua.Elements is { Count: >= 4 } earlier && ScreenRules.Changes(earlier, seen.Elements).Removed > earlier.Count / 2)
        {
            await Task.Delay(600);
            seen = await Again() ?? seen;
        }
        // Stopped or withdrawn meanwhile: this look is nobody's.
        if (stopped.IsCancellationRequested || stops != this.stops) return after;
        if (CuaDriver.Code(seen.Degraded) == "screen_locked") throw new DeviceFailure("locked");
        // Addresses carry over only within one run of Cua.
        var count = Keep(seen, still, who.Key, before?.Find, before?.Cua.Run == seen.Run ? before.Look : null, handsThen);
        var (changed, removed) = ScreenRules.Changes(before?.Cua.Elements ?? [], seen.Elements);
        return after with
        {
            IsComplete = seen.IsComplete, Look = count, Elements = seen.Elements, Incomplete = Incomplete(seen),
            Picture = seen.Picture is null ? null : new(seen.Width, seen.Height, seen.Mime), PictureData = seen.Picture,
            Changed = [.. Listed(changed).Take(ChangedShown)], Removed = removed,
        };

        async Task<T?> Try<T>(Func<Task<T>> work) where T : class
        {
            try { return await Step(stops, stopped, work); } catch (Exception e) when (e is DeviceFailure or OperationCanceledException) { return null; }
        }
    }

    // MARK: Who uses the screen

    /// <summary>This session's turn has the screen now, or another's has and it is refused.</summary>
    private void TakeControl(ScreenWho who, CancellationToken stopped)
    {
        if (string.IsNullOrEmpty(who.Turn)) throw new DeviceFailure("no-turn");
        stopped.ThrowIfCancellationRequested();
        // Its end came first (a hand on the way overtaken by the release).
        if (endedTurns.Contains(who.Turn)) throw new DeviceFailure("stopped");
        if (control is { } old && Stopwatch.GetElapsedTime(old.Last) > controlLimit) SetControl(null);
        if (control is { } other && other.Who.Key != who.Key) throw new DeviceFailure("busy", other.Who.Agent);
        // The same session in a later turn: the earlier one is over.
        var hasChanged = control?.Who != who;
        control = new ScreenControl(who, Stopwatch.GetTimestamp());
        if (hasChanged) onControl(who.Agent);
        if (controlEnds is not null) return;
        // Each hand moves the end; the watch sleeps until then.
        controlEnds = new CancellationTokenSource();
        _ = EndLater(controlEnds.Token);
    }

    private async Task EndLater(CancellationToken over)
    {
        while (control is { } now)
        {
            var left = controlLimit - Stopwatch.GetElapsedTime(now.Last);
            if (left <= TimeSpan.Zero)
            {
                SetControl(null);
                return;
            }
            try { await Task.Delay(left, over); } catch (OperationCanceledException) { return; }
        }
    }

    /// <summary>This session's turn still has the screen: after every wait.</summary>
    private void Holds(ScreenWho who)
    {
        if (control?.Who.Key != who.Key || control.Who.Turn != who.Turn) throw new DeviceFailure("stopped");
    }

    private void SetControl(ScreenControl? next)
    {
        var had = control?.Who.Agent;
        control = next;
        if (next is null)
        {
            controlEnds?.Cancel();
            controlEnds = null;
        }
        if (had != next?.Who.Agent) onControl(next?.Who.Agent);
    }

    /// <summary>Only the turn that has it lets go of it.</summary>
    /// <param name="ended">The server says the turn is over; it takes nothing again.</param>
    private bool Releasing(ScreenWho who, bool ended)
    {
        if (ended && who.Turn is { } over)
        {
            endedTurns.Add(over);
            if (endedTurns.Count > 64) endedTurns.RemoveRange(0, endedTurns.Count - 64);
        }
        if (control is null || who.Turn is null || control.Who.Key != who.Key || control.Who.Turn != who.Turn) return false;
        SetControl(null);
        return true;
    }

    // MARK: Points and looks

    /// <summary>A hand with points waits for looks of that window under way, and looks wait for it:
    /// Cua reads points in its last picture.</summary>
    private async Task Pointing(long window)
    {
        var clock = Stopwatch.StartNew();
        while (lookingAt.GetValueOrDefault(window) > 0 && clock.Elapsed < TimeSpan.FromSeconds(5)) await Task.Delay(20);
        pointsIn.Add(window);
    }

    private void Pointed(long window) => pointsIn.Remove(window);

    /// <summary>A hand of this session ended: looks from before it are old for everyone else.</summary>
    private void HandDone(ScreenWho who)
    {
        lastHand[who.Key] = ++hands;
        if (control is not null) control = control with { Last = Stopwatch.GetTimestamp() };
    }

    // MARK: One hand at a time

    private Task TakeHand()
    {
        if (!handBusy)
        {
            handBusy = true;
            return Task.CompletedTask;
        }
        var turn = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        handWaiting.Enqueue(turn);
        return turn.Task;
    }

    private void GiveHand()
    {
        if (handWaiting.TryDequeue(out var next)) next.SetResult();
        else handBusy = false;
    }

    /// <summary>Waits until the person has stopped using keyboard and mouse for a moment, or
    /// refuses.</summary>
    /// <param name="program">The person works in the program the hand goes to; said when they do
    /// not pause.</param>
    private async Task Quiet(int stops, CancellationToken stopped, string? program = null)
    {
        var clock = Stopwatch.StartNew();
        while (person.Idle() < QuietFor)
        {
            if (clock.Elapsed > person.Patience) throw new DeviceFailure("person-busy", program ?? "");
            await Task.Delay(person.Tick, stopped);
            Validate(stops, stopped);
        }
    }

    /// <summary>A hand that a stop can end: given 300 ms to finish, then Cua is ended.</summary>
    /// <param name="letGo">Buttons and modifier keys it may hold are let go after.</param>
    private async Task<CuaDriver.Outcome> Guarded(int stops, CancellationToken stopped, bool letGo, Func<Task<CuaDriver.Outcome>> hand)
    {
        stopped.ThrowIfCancellationRequested();
        if (stops != this.stops) throw new DeviceFailure("stopped");
        var finished = new Flag();
        // A stop between here and Cua: Cua sends nothing of it (CuaDriver.Called).
        CuaDriver.Halt.Value = halted;
        CuaDriver.Outcome? result = null;
        CuaDriver.Failure? failure = null;
        await using (stopped.Register(() => _ = Task.Run(async () =>
        {
            await Task.Delay(300);
            if (!finished.IsSet) await Cua.Stop();
        })))
        {
            try { result = await hand(); }
            catch (CuaDriver.Failure e) { failure = e; }
            finally { finished.Set(); }
        }
        if (stopped.IsCancellationRequested || stops != this.stops)
        {
            // Ended in the middle: what it held down must not stay down, once Cua can no
            // longer press it again.
            await Cua.Gone();
            person.LetGo();
            throw new DeviceFailure("stopped");
        }
        if (failure is null) return result!;
        if (letGo)
        {
            await Cua.Gone();
            person.LetGo();
        }
        // Cua ended or failed under it: whether it arrived is unknown.
        return new(CuaDriver.Effect.Unverifiable, "failed");
    }
}

/// <summary>The hands' rules that need no state.</summary>
internal static class ScreenRules
{
    /// <summary>How a program is named: "C:\…\notepad.exe", the id of a packaged app
    /// ("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"), or "Notepad".</summary>
    public static CuaDriver.ProgramKind KindOf(string app)
    {
        if (app.StartsWith("\\\\", StringComparison.Ordinal) || app.StartsWith('/') || (app.Length > 2 && char.IsAsciiLetter(app[0]) && app[1] == ':' && app[2] is '\\' or '/')) return CuaDriver.ProgramKind.Path;
        return app.Contains('!') && app.Contains('_') && !app.Contains(' ') ? CuaDriver.ProgramKind.PackagedApp : CuaDriver.ProgramKind.Name;
    }

    /// <summary>somora's own app, under any name or path it may be asked for by.</summary>
    public static bool IsOurs(string program)
    {
        if (program.StartsWith("ai.somora", StringComparison.OrdinalIgnoreCase)) return true;
        if (ScreenProgram.NameOf(program.Trim().Trim('"')).Equals("somora", StringComparison.OrdinalIgnoreCase)) return true;
        if (!Path.IsPathFullyQualified(program)) return false;
        try { return Path.GetFullPath(program).StartsWith(AppContext.BaseDirectory, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal); }
        catch (Exception e) when (e is ArgumentException or IOException or NotSupportedException) { return false; }
    }

    public static bool IsWebAddress(string address) => Uri.TryCreate(address, UriKind.Absolute, out var url) && url.Scheme is "http" or "https";

    /// <summary>How long a program may take to grab the focus after a hand (a new tab focuses its
    /// address bar a moment after the click).</summary>
    public static readonly TimeSpan FocusSettles = TimeSpan.FromMilliseconds(250);
    /// <summary>How long after giving the focus back it is looked at again.</summary>
    public static readonly TimeSpan FocusStays = TimeSpan.FromMilliseconds(150);

    /// <summary>Whether a value an element shows is the one given: spaces and line breaks as a look
    /// gives them, long ones cut by the look, numbers by their value.</summary>
    public static bool Shows(string shown, string wanted, string? label, bool number = false)
    {
        static string Plain(string text) => CuaDriver.Spaces.Replace(text, " ").Trim();
        string have = Plain(shown), want = Plain(wanted);
        if (have == want) return true;
        // A look leaves out a value that is the same as the label.
        if (have.Length == 0 && label is not null && Plain(label) == want && want.Length > 0) return true;
        // Cut by the look after 200 characters (CuaDriver.Short).
        if (have.EndsWith('…') && Characters.Count(have) == 201 && want.StartsWith(have[..^1], StringComparison.Ordinal)) return true;
        // A slider's value: 0.5 is 0.50.
        return number && double.TryParse(have, NumberStyles.Float, CultureInfo.InvariantCulture, out var a) && double.TryParse(want, NumberStyles.Float, CultureInfo.InvariantCulture, out var b) && Math.Abs(a - b) <= 1e-9 * Math.Max(1, Math.Abs(b));
    }

    /// <summary>"7.12": look 7, element 12.</summary>
    public static (long Look, long Element)? Address(string text)
    {
        var parts = text.Trim('[', ']', ' ').Split('.', StringSplitOptions.RemoveEmptyEntries);
        return parts.Length == 2 && long.TryParse(parts[0], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var look) && long.TryParse(parts[1], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var element) ? (look, element) : null;
    }

    /// <summary>"ctrl+shift+s" → ("s", ["ctrl", "shift"]). The server's texts name a Mac's keys:
    /// "cmd+s" is Ctrl+S here, not the Windows key, which is "win".</summary>
    public static (string Key, IReadOnlyList<string> Modifiers)? Keys(string text)
    {
        static string? Modifier(string name) => name switch
        {
            "cmd" or "command" or "ctrl" or "control" => "ctrl",
            "shift" => "shift",
            "option" or "alt" or "opt" => "alt",
            "win" or "windows" => "win",
            _ => null,
        };
        var parts = text.ToLowerInvariant().Split('+', StringSplitOptions.RemoveEmptyEntries).Select(p => p.Trim()).ToList();
        if (text.TrimEnd().EndsWith('+') || parts.Count == 0 || parts[^1].Length == 0 || parts[^1] == "fn" || Modifier(parts[^1]) is not null) return null;
        var modifiers = new List<string>();
        foreach (var part in parts.SkipLast(1))
        {
            if (Modifier(part) is not { } name) return null;
            if (!modifiers.Contains(name)) modifiers.Add(name);
        }
        return (parts[^1], modifiers);
    }

    /// <summary>Cua's outcome as agents read it.</summary>
    public static ScreenActed Result(CuaDriver.Outcome outcome, string app, long? arrived, long? of)
    {
        var word = outcome.Effect switch { CuaDriver.Effect.Confirmed => "done", CuaDriver.Effect.Refused => "refused", _ => "sent" };
        return new ScreenActed
        {
            Outcome = word, Front = outcome.IsFront, App = app,
            Why = word == "done" ? null : outcome.Code,
            Of = of, Arrived = of is null ? null : arrived,
            Unfinished = outcome.Committed is "not_committed" or "unproven" && word != "refused" ? true : null,
        };
    }

    /// <summary>The element of one look in another: alike in kind, name and depth, at the same
    /// place among those alike. Null when that is in doubt.</summary>
    public static CuaDriver.Element? Same(CuaDriver.Element element, IEnumerable<CuaDriver.Element> earlier, IEnumerable<CuaDriver.Element> later)
    {
        var key = SameKey(element);
        var alike = earlier.Where(e => !e.IsShown && SameKey(e) == key).ToList();
        var there = later.Where(e => !e.IsShown && SameKey(e) == key).ToList();
        var place = alike.FindIndex(e => e.Index == element.Index);
        return alike.Count == there.Count && place >= 0 ? there[place] : null;
    }

    /// <summary>Emoji, which some programs take only in front.</summary>
    public static bool HasEmoji(string text) => text.EnumerateRunes().Any(r => r.Value is >= 0x1F000 and <= 0x1FAFF or 0x203C or 0x2049 or 0x2122 or 0x2139 or >= 0x2194 and <= 0x21AA or >= 0x25AA and <= 0x25FE or 0x3030 or 0x303D or 0x3297 or 0x3299 or >= 0x2600 and <= 0x27BF or >= 0x2B00 and <= 0x2BFF or >= 0x2300 and <= 0x23FF);

    /// <summary>Why the look after a hand could not be had.</summary>
    public static readonly IReadOnlyDictionary<string, string> AfterwardsWhy = new Dictionary<string, string>
    {
        ["locked"] = "the PC was locked", ["stopped"] = "agents were stopped", ["macos-asks"] = "Windows asks the person something",
    };

    /// <summary>Kind, name and depth: what makes two elements of two looks the same.</summary>
    public static (bool, string, string, long) SameKey(CuaDriver.Element e) => (e.IsShown, e.Role, e.Label ?? "", e.Depth);

    /// <summary>What is new or different, and how many are gone. Elements are the same when kind,
    /// name and depth match, in their order.</summary>
    public static (IReadOnlyList<CuaDriver.Element> Changed, int Removed) Changes(IEnumerable<CuaDriver.Element> earlier, IEnumerable<CuaDriver.Element> later)
    {
        var waiting = earlier.GroupBy(SameKey).ToDictionary(g => g.Key, g => new Queue<CuaDriver.Element>(g));
        var changed = new List<CuaDriver.Element>();
        foreach (var e in later)
        {
            if (!waiting.TryGetValue(SameKey(e), out var same) || !same.TryDequeue(out var was) || was.Value != e.Value || was.IsEnabled != e.IsEnabled) changed.Add(e);
        }
        return (changed, waiting.Values.Sum(q => q.Count));
    }
}
