using System.Globalization;
using Somora.Core.Platform;

namespace Somora.Core.Tests;

/// <summary>The hands of agents on the screen, against a stand-in for cua-driver that answers as
/// 0.79.3 does: snapshots, stale addresses, outcomes.</summary>
[Collection(OneAtATime.Name)]
public sealed class ScreenHandsTests : IDisposable
{
    /// <summary>The person, as the tests need them.</summary>
    private sealed class Person
    {
        private readonly Lock gate = new();
        private int? stealing;
        private int focusCalls;
        private int lettings;

        /// <summary>The program in front.</summary>
        public volatile int Front = 4242;
        /// <summary>Giving the focus back does not take.</summary>
        public volatile bool Sticks;
        public volatile bool IsLocked, IsAsked;
        private double idle = 100, clicked = 100;
        public double Idle { get => Volatile.Read(ref idle); set => Volatile.Write(ref idle, value); }
        public double Clicked { get => Volatile.Read(ref clicked); set => Volatile.Write(ref clicked, value); }
        public int LetGo => Volatile.Read(ref lettings);

        /// <summary>The program that takes the focus after a hand: at the second look at it, given
        /// back by the next; or for good, when it sticks.</summary>
        public int? Steal { set { lock (gate) { stealing = value; focusCalls = 0; } } }

        private PersonFocus Focus()
        {
            lock (gate)
            {
                focusCalls++;
                return stealing is { } pid && (focusCalls == 2 || (Sticks && focusCalls > 1)) ? new(pid, 7) : new(4242, 99);
            }
        }

        public PersonInput Input => new()
        {
            Idle = () => Idle, Front = () => Front, TopWindow = (_, _) => 7, LetGo = () => Interlocked.Increment(ref lettings),
            Focus = Focus, Clicked = () => Clicked, IsLocked = () => IsLocked, IsAsked = () => IsAsked,
            Tick = TimeSpan.FromMilliseconds(20), Patience = TimeSpan.FromMilliseconds(300),
        };
    }

    /// <summary>The machine, where a test needs it to say something of its own.</summary>
    private sealed class FakeSystem : IScreenSystem
    {
        public volatile bool IsElevated;
        public string? Opens;
        public PersonInput Person => throw new InvalidOperationException();
        public ScreenProgram? Program(int pid) => new("/usr/bin/forms", 1);
        public bool IsOutOfReach(int pid) => IsElevated;
        public string? Opener(string target) => Opens;
        public byte[]? Jpeg(byte[] picture) => null;
    }

    private readonly TestFolder folder = new();
    private readonly Person person = new();
    private readonly FakeSystem system = new();
    private readonly DeviceScreen screen;

    public ScreenHandsTests()
    {
        var script = folder["cua-driver"];
        File.WriteAllText(script, FakeCua);
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(script, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        screen = new DeviceScreen(new CuaDriver(script, "ai.somora.test"), person.Input, system);
    }

    public void Dispose()
    {
        screen.Stop().GetAwaiter().GetResult();
        folder.Dispose();
    }

    private static readonly ScreenWho ada = new("ada", "main", "t1");
    private static readonly ScreenWho bob = new("bob", "other", "t9");

    private static ScreenAct Act(string verb, string? element = null, string? text = null, string? value = null, string? keys = null, double? x = null, double? y = null, bool front = false) =>
        new() { Verb = verb, Window = 7, Element = element, X = x, Y = y, Text = text, Value = value, Keys = keys, Front = front, MaxEdge = 400 };

    private string Asked => File.Exists(folder["asked"]) ? File.ReadAllText(folder["asked"]) : "";
    private int Times(string text) => Asked.Split(text).Length - 1;
    private int CuaPid => int.Parse(File.ReadAllText(folder["pid"]), CultureInfo.InvariantCulture);
    private void Mark(string name) => File.WriteAllText(folder[name], "");

    private async Task<ScreenLook> Look(ScreenWho who, bool picture = false) => (await screen.Look(7, null, picture, 400, who.Key, default)).Look;
    private async Task<ScreenActed> Do(ScreenAct act, ScreenWho? who = null) => (await screen.Act(act, who ?? ada, default)).Acted;

    private static async Task Refused(string code, string? message, Func<Task> work)
    {
        var failure = await Assert.ThrowsAsync<DeviceFailure>(work);
        Assert.Equal((code, message ?? ""), (failure.Code, failure.Message));
    }

    /// <summary>A hand needs a turn, and while one session's turn uses the screen, another's is
    /// refused; once given up, it may.</summary>
    [DeviceFact]
    public async Task HandsOneAtATime()
    {
        var look = await Look(ada, picture: true);
        var noTurn = ada with { Turn = null };
        await Refused("no-turn", null, () => Do(Act("click", $"{look.Look}.1"), noTurn));
        // The window shows it.
        Assert.Equal("done", (await Do(Act("click", $"{look.Look}.1"))).Outcome);
        await Refused("busy", "ada", () => Do(Act("press", keys: "return"), bob));
        // Looking is still for everyone.
        await Look(bob);
        // An earlier turn of the same session does not give it up for a later one.
        Assert.False(await screen.Release(ada with { Turn = "t0" }, true));
        // Nor one without a turn.
        Assert.False(await screen.Release(noTurn, false));
        // bob has nothing to let go of.
        Assert.False(await screen.Release(bob, false));
        await Refused("busy", "ada", () => Do(Act("press", keys: "return"), bob));
        Assert.True(await screen.Release(ada, true));
        // A hand of that turn still on its way takes nothing.
        await Refused("stopped", null, () => Do(Act("press", keys: "return")));
        var pressed = await Do(Act("press", keys: "cmd+s"), bob);
        Assert.Equal(("sent", "Forms"), (pressed.Outcome, pressed.App));
        // A chord through press_key: Cua 0.86 has no `hotkey` any more.
        Assert.Contains("""
            "modifiers":["ctrl"]
            """, Asked);
        Assert.Contains("""
            "key":"s"
            """, Asked);
        Assert.DoesNotContain("""
            "name":"hotkey"
            """, Asked);
    }

    /// <summary>Who uses the screen is told, once for each change.</summary>
    [DeviceFact]
    public async Task ControlIsTold()
    {
        var told = new List<string?>();
        await screen.Watch(told.Add);
        await Do(Act("press", keys: "return"));
        await Do(Act("press", keys: "tab"));
        await screen.Release(ada, false);
        await Do(Act("press", keys: "return"), bob);
        await screen.Stop();
        Assert.Equal(["ada", null, "bob", null], told);
    }

    /// <summary>After a hand somora looks again; the agent's addresses still count for what is
    /// still there, and the answer says what changed.</summary>
    [DeviceFact]
    public async Task AddressesAfterAHand()
    {
        var look = await Look(ada);
        Assert.Equal(1, look.Look);
        Assert.Contains(look.Elements, e => e is { Label: "Save", I: 1 });
        var (clicked, picture) = await screen.Act(Act("click", "1.1"), ada, default);
        Assert.Equal(("done", 2), (clicked.Outcome, clicked.Look));
        Assert.Null(picture);
        // Only what is new.
        Assert.Equal(["Saved"], clicked.Changed!.Select(e => e.Label));
        // [1.2] is the title field, still there: it counts.
        var typed = await Do(Act("type", "1.2", text: "Lunch with Bea"));
        Assert.Equal(("done", 14, 14), (typed.Outcome, typed.Arrived, typed.Of));
        Assert.Equal("Lunch with Bea", typed.Changed!.First(e => e.Label == "Title").Value);
        // Found again in somora's look.
        Assert.Contains("""
            "element_token":"s00000002:2"
            """, Asked);
        // A look of the agent's own: from then on only its addresses count.
        await Look(ada);
        await Refused("stale", "[1.2]", () => Do(Act("type", "1.2", text: "x")));
        await Refused("bad-request", "1-2 is no address; they look like 7.12.", () => Do(Act("type", "1-2", text: "x")));
    }

    /// <summary>Another session's hand since a look makes it old.</summary>
    [DeviceFact]
    public async Task OthersHandsMakeLooksOld()
    {
        await Look(ada);
        await Look(bob);
        await Do(Act("click", "1.1"), bob);
        Assert.True(await screen.Release(bob, false));
        await Refused("stale", "[1.2]", () => Do(Act("type", "1.2", text: "x")));
    }

    /// <summary>Nothing sent: no look after it, and the addresses stay.</summary>
    [DeviceFact]
    public async Task RefusedLeavesAddresses()
    {
        await Look(ada);
        var refused = await Do(Act("click", "1.4"));
        Assert.Equal(("refused", "needs-front", null), (refused.Outcome, refused.Why, refused.Look));
        Assert.Equal("done", (await Do(Act("click", "1.1"))).Outcome);
    }

    /// <summary>Long text into an element goes at once: Cua writes it through UI Automation and
    /// the field's cursor is at its start afterwards, where a second piece would land. The
    /// agent is told so.</summary>
    [DeviceFact]
    public async Task LongText()
    {
        await Look(ada);
        var typed = await Do(Act("type", "1.2", text: string.Concat(Enumerable.Repeat("äbc🐨 ", 50))));
        Assert.Equal(("done", 250, 250, true), (typed.Outcome, typed.Arrived, typed.Of, typed.CursorAtStart));
        Assert.Equal(1, Times("""
            "name":"type_text"
            """));
    }

    /// <summary>Where Cua cannot say how many keys went, no count is made up.</summary>
    [DeviceFact]
    public async Task UnknownCount()
    {
        await Look(ada);
        var brief = await Do(Act("type", "1.6", text: "twelve chars"));
        // The field shows it afterwards: done; Cua counted the keys.
        Assert.Equal(("done", 12, 12), (brief.Outcome, brief.Arrived, brief.Of));
        var look = await Look(ada);
        var typed = await Do(Act("type", $"{look.Look}.6", text: string.Concat(Enumerable.Repeat("xyz ", 150))));
        // Into an element at once; the field shows it: done, all of it.
        Assert.Equal(("done", 600, 600), (typed.Outcome, typed.Arrived, typed.Of));
    }

    /// <summary>A web page's dropdown: one batch in front, with the look's session; refused as a
    /// whole is refused; a disabled one is not clicked.</summary>
    [DeviceFact]
    public async Task WebSelect()
    {
        var look = await Look(ada, picture: true);
        var chosen = await Do(Act("select", $"{look.Look}.7", value: "Größe"));
        Assert.Equal(("done", "Größe", true), (chosen.Outcome, chosen.Shows, chosen.Front));
        // Key by key, at the middle in picture pixels.
        Assert.Contains("""
            "key":"ö"
            """, Asked);
        Assert.Contains("""
            "x":275
            """, Asked);
        await Refused("bad-request", "select in a web page takes an entry's name of at most 60 characters.", () => Do(Act("select", $"{chosen.Look}.7", value: new string('x', 61))));
        // Refused as a whole, before any step: refused, not sent.
        Mark("batch-refused");
        look = await Look(ada, picture: true);
        Assert.Equal("refused", (await Do(Act("select", $"{look.Look}.7", value: "Medium"))).Outcome);
        File.Delete(folder["batch-refused"]);
        // Disabled since the look: no click, no keys.
        look = await Look(ada, picture: true);
        Mark("web-off");
        const string batch = "\"name\":\"run_steps\"";
        var batches = Times(batch);
        await Refused("not-here", "That dropdown is disabled now.", () => Do(Act("select", $"{look.Look}.7", value: "Medium")));
        Assert.Equal(batches, Times(batch));
    }

    /// <summary>A dropdown: in front, and done only when it shows exactly that.</summary>
    [DeviceFact]
    public async Task Select()
    {
        await Look(ada);
        var chosen = await Do(Act("select", "1.3", value: "Green"));
        Assert.Equal(("done", "Green", true), (chosen.Outcome, chosen.Shows, chosen.Front));
        // Exactly that, or not done.
        var lower = await Do(Act("select", "2.3", value: "green"));
        Assert.Equal(("sent", "Green"), (lower.Outcome, lower.Shows));
        Assert.Contains("""
            "name":"bring_to_front"
            """, Asked);
        var missed = await Do(Act("select", "3.3", value: "Gre"));
        Assert.Equal(("sent", "Gre…"), (missed.Outcome, missed.Shows));
        await Refused("not-here", "select works on dropdowns; this is a TextField.", () => Do(Act("select", "3.2", value: "x")));
    }

    /// <summary>The person keeps using the PC: nothing comes to the front.</summary>
    [DeviceFact]
    public async Task PersonBusy()
    {
        person.Idle = 0.1;
        await Look(ada);
        await Refused("person-busy", null, () => Do(Act("select", "1.3", value: "Green")));
        Assert.DoesNotContain("bring_to_front", Asked);
        // In the background it goes on all the same.
        Assert.Equal("done", (await Do(Act("click", "1.1"))).Outcome);
    }

    /// <summary>A stop ends a hand under way within a moment, lets go of what it held, and nothing
    /// after it is done.</summary>
    [DeviceFact]
    public async Task StopInTheMiddle()
    {
        await Look(ada);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var slow = Do(Act("click", "1.5"));
        await Task.Delay(300);
        await screen.Stop();
        await Refused("stopped", null, () => slow);
        Assert.True(clock.Elapsed.TotalSeconds < 2);
        Assert.Equal(1, person.LetGo);
    }

    /// <summary>The same for one hand alone, which the server or the host cancels.</summary>
    [DeviceFact]
    public async Task CancelInTheMiddle()
    {
        await Look(ada);
        using var stop = new CancellationTokenSource();
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var slow = screen.Act(Act("click", "1.5"), ada, stop.Token);
        await Task.Delay(300);
        await stop.CancelAsync();
        await Refused("stopped", null, () => slow);
        Assert.True(clock.Elapsed.TotalSeconds < 3);
        Assert.Equal(1, person.LetGo);
        Assert.False(await screen.Cua.IsRunning);
    }

    /// <summary>A point in the picture, and in front the window must be on top there.</summary>
    [DeviceFact]
    public async Task Points()
    {
        await Look(ada, picture: true);
        Assert.NotEqual("refused", (await Do(Act("click", x: 20, y: 30))).Outcome);
        Assert.Contains("""
            "x":20,"y":30
            """, Asked);
        await Refused("outside", "500,30 is outside the picture (400x300).", () => Do(Act("click", x: 500, y: 30)));
        // In front: on top there, by the screen's own list (here: window 7 everywhere).
        var front = await Do(Act("click", x: 40, y: 50, front: true));
        Assert.True(front.Front && front.Outcome != "refused");
        Assert.Contains("""
            "delivery_mode":"foreground"
            """, Asked);
    }

    /// <summary>Never somora itself.</summary>
    [DeviceFact]
    public async Task NotOurs()
    {
        foreach (var name in new[] { "somora", "Somora.exe", "ai.somora.windows", Path.Combine(AppContext.BaseDirectory, "anything.exe") }) await Refused("protected", null, () => screen.Open(name, null, null, ada, default));
        const string onlyWeb = "Only web addresses (http, https) are opened this way.";
        await Refused("not-here", onlyWeb, () => screen.Open(null, null, "ms-settings:privacy", ada, default));
        await Refused("not-here", onlyWeb, () => screen.Open("ms-settings:privacy", null, null, ada, default));
        var opened = await screen.Open("Forms", null, null, ada, default);
        Assert.Equal(("done", "Forms"), (opened.Outcome, opened.App));
        Assert.Equal([7], opened.Windows.Select(w => w.Id));
    }

    /// <summary>What nothing opens, what is not there, and what opens in somora is refused; a file
    /// is on its way, not done.</summary>
    [DeviceFact]
    public async Task OpensFiles()
    {
        await Refused("ENOENT", "No such file: /no/such", () => screen.Open(null, "/no/such", null, ada, default));
        Mark("note.txt");
        await Refused("no-app", "No program on this PC opens that.", () => screen.Open(null, folder["note.txt"], null, ada, default));
        system.Opens = "/opt/somora/Somora.exe";
        await Refused("protected", null, () => screen.Open(null, folder["note.txt"], null, ada, default));
        system.Opens = "/usr/bin/forms";
        Assert.Equal("sent", (await screen.Open(null, folder["note.txt"], null, ada, default)).Outcome);
        Assert.Contains($"\"urls\":[\"{folder["note.txt"]}\"]", Asked);
        // With a program, it is what that program is given.
        await screen.Open("Forms", folder["note.txt"], null, ada, default);
        Assert.Contains($"\"name\":\"Forms\",\"additional_arguments\":[\"{folder["note.txt"]}\"]", Asked);
    }

    /// <summary>An element and a point at once is refused, not guessed at.</summary>
    [DeviceFact]
    public async Task ElementOrPoint()
    {
        await Look(ada, picture: true);
        foreach (var verb in new[] { "set", "select", "click" }) await Refused("bad-request", "Give an element or a point, not both.", () => Do(Act(verb, "1.2", value: "x", x: 10, y: 10)));
        Assert.DoesNotContain("set_value", Asked);
    }

    /// <summary>Without a look before, a change in the window proves nothing.</summary>
    [DeviceFact]
    public async Task NoLookNoProof() => Assert.Equal("sent", (await Do(Act("press", keys: "return"))).Outcome);

    /// <summary>set is done only when the element shows the value: a program that takes it and shows
    /// nothing of it, while something else in the window changes, gets "sent" and what the
    /// element shows.</summary>
    [DeviceFact]
    public async Task SetShowsOrNot()
    {
        var look = await Look(ada);
        var title = await Do(Act("set", $"{look.Look}.2", value: "Hallo  Welt"));
        Assert.Equal(("done", null, null), (title.Outcome, title.NotShown, title.Shows));
        foreach (var isConfirmed in new[] { false, true })
        {
            if (isConfirmed) Mark("set-confirmed");
            look = await Look(ada);
            var notes = await Do(Act("set", $"{look.Look}.6", value: "Hallo\n\nTest"));
            Assert.Equal(("sent", true, ""), (notes.Outcome, notes.NotShown, notes.Shows));
        }
        // Named after its text: found by its place, done.
        Mark("takes-label");
        look = await Look(ada);
        var named = await Do(Act("set", $"{look.Look}.6", value: "Hallo\n\nTest"));
        Assert.Equal(("done", null), (named.Outcome, named.NotShown));
    }

    /// <summary>A program that takes the keyboard focus after a hand in the background: the
    /// person's window comes back, and the answer says so. Not when the person clicked
    /// meanwhile.</summary>
    [DeviceFact]
    public async Task FocusGivenBack()
    {
        var look = await Look(ada);
        var pid = CuaPid;
        Assert.Null((await Do(Act("click", $"{look.Look}.1"))).TookFocus);
        Assert.DoesNotContain("bring_to_front", Asked);
        person.Steal = pid;
        Assert.Equal("back", (await Do(Act("press", keys: "return"))).TookFocus);
        Assert.Contains("""
            "name":"bring_to_front","arguments":{"pid":4242,"window_id":99}
            """, Asked);
        // A program opened that comes to the front a moment later.
        person.Steal = pid;
        Assert.Equal("back", (await screen.Open("Forms", null, null, ada, default)).TookFocus);
        // Giving it back does not take: said.
        person.Steal = pid;
        person.Sticks = true;
        Assert.Equal("kept", (await Do(Act("press", keys: "return"))).TookFocus);
        person.Sticks = false;
        // The person clicked meanwhile: what is in front is theirs.
        person.Steal = pid;
        person.Clicked = 0;
        var before = Times("bring_to_front");
        Assert.Null((await Do(Act("press", keys: "return"))).TookFocus);
        Assert.Equal(before, Times("bring_to_front"));
    }

    /// <summary>In the program the person works in, a hand in the background waits for them to
    /// pause, and says so when they do not.</summary>
    [DeviceFact]
    public async Task SamePersonWaits()
    {
        var look = await Look(ada);
        person.Front = CuaPid;
        person.Idle = 0;
        await Refused("person-busy", "Forms", () => Do(Act("click", $"{look.Look}.1")));
        Assert.DoesNotContain("""
            "name":"click"
            """, Asked);
        person.Idle = 100;
        Assert.Equal("done", (await Do(Act("click", $"{look.Look}.1"))).Outcome);
        // Another program than theirs: no wait.
        person.Front = 4242;
        person.Idle = 0;
        Assert.Equal("sent", (await Do(Act("press", keys: "return"))).Outcome);
    }

    /// <summary>A window of a program that runs as administrator: looking says why there is little
    /// to see, a hand is refused before Cua hears of it.</summary>
    [DeviceFact]
    public async Task RunsAsAdministrator()
    {
        system.IsElevated = true;
        Assert.Equal("the program runs as administrator, and Windows shows little of it to others and lets none use it", (await Look(ada)).Incomplete);
        await Refused("not-here", DeviceScreen.OutOfReachText, () => Do(Act("click", "1.1")));
        Assert.DoesNotContain("""
            "name":"click"
            """, Asked);
        // Only Cua noticed: the same words.
        system.IsElevated = false;
        await Refused("not-here", DeviceScreen.OutOfReachText, () => Do(Act("scroll") with { Direction = "up" }));
        // The screen is not left taken by it.
        Assert.Equal("done", (await Do(Act("click", "1.1"))).Outcome);
    }

    /// <summary>Locked, or Windows asking on a screen of its own: nothing is tried.</summary>
    [DeviceFact]
    public async Task LockedOrAsked()
    {
        await Look(ada);
        var before = Asked;
        person.IsLocked = true;
        await Refused("locked", null, () => Look(ada));
        await Refused("locked", null, () => Do(Act("click", "1.1")));
        person.IsLocked = false;
        person.IsAsked = true;
        await Refused("macos-asks", null, () => screen.Windows(null, default));
        await Refused("macos-asks", null, () => Do(Act("click", "1.1")));
        Assert.Equal(before, Asked);
    }

    /// <summary>A stop that came before the hand reached Cua: nothing goes out.</summary>
    [DeviceFact]
    public async Task StopBeforeCua()
    {
        await Look(ada);
        var halt = new Flag();
        halt.Set();
        CuaDriver.Halt.Value = halt;
        await Assert.ThrowsAsync<CuaDriver.Failure>(() => screen.Cua.Press(new(7, 1, "Forms", "", true, 1, true, false), null, new(1, 1)));
        CuaDriver.Halt.Value = null;
        Assert.DoesNotContain("""
            "name":"click"
            """, Asked);
    }

    internal const string FakeCua = """"
        #!/usr/bin/python3 -I
        import json, os, sys, time
        here = os.path.dirname(sys.argv[0])
        out = open(os.path.join(here, "asked"), "a")
        open(os.path.join(here, "pid"), "w").write(str(os.getpid()))
        state = {"snap": 0, "saved": False, "title": "", "color": "Red", "size": "Small", "web_on": True, "batch_refused": False}
        def element(i, role, label, value=None, x=0):
            e = {"element_index": i, "role": role, "label": label, "depth": 1, "parent_index": 0, "frame": {"x": 110 + x, "y": 110, "w": 50, "h": 20}}
            if value is not None: e["value"] = value
            return e
        def window():
            return {"window_id": 7, "pid": os.getpid(), "app_name": "Forms", "title": "New Entry", "is_on_screen": True, "z_index": 3, "bounds": {"x": 100, "y": 100, "width": 400, "height": 300}}
        def outcome(effect, **more):
            return {"structuredContent": dict({"effect": effect, "route": "accessibility", "delivery": {"mode": "background"}}, **more)}
        def refuse(code):
            return {"isError": True, "content": [{"type": "text", "text": code}], "structuredContent": {"refusal": {"code": code, "message": code}}}
        def token(a):
            t = a.get("element_token")
            if t is None: return None
            snap, row = t.split(":")
            if snap != "s%08x" % state["snap"]: return "stale"
            return int(row)
        for line in sys.stdin:
            m = json.loads(line)
            out.write(line); out.flush()
            if "id" not in m: continue
            p = m.get("params", {}); a = p.get("arguments", {}); name = p.get("name")
            r = {}
            if m["method"] == "initialize": r = {"protocolVersion": "2025-06-18", "capabilities": {}}
            elif name == "list_windows": r = {"structuredContent": {"windows": [window()]}}
            elif name == "get_window_state":
                state["snap"] += 1
                state["web_on"] = not os.path.exists(os.path.join(here, "web-off"))
                els = [{"element_index": 0, "role": "AXWindow", "title": "New Entry", "depth": 0, "frame": {"x": 100, "y": 100, "w": 400, "h": 300}},
                       element(1, "AXButton", "Save"), element(2, "AXTextField", "Title", state["title"], 60), element(3, "AXPopUpButton", "Color", state["color"], 120),
                       element(4, "AXButton", "Covered"), element(5, "AXButton", "Slow"), element(6, "AXTextArea", state.get("notes_label", "Notes"), state.get("notes", ""), 180),
                       dict(element(7, "AXPopUpButton", "Size", state["size"], 240), in_web_content=True, enabled=state["web_on"])]
                obs = [{"role": "AXStaticText", "label": "Saved", "parent_index": 0, "depth": 1}] if state["saved"] else []
                r = {"content": ([{"type": "image", "mimeType": "image/jpeg", "data": "anBlZw=="}] if a.get("include_screenshot") else []),
                     "structuredContent": {"window_title": "New Entry", "snapshot_id": "s%08x" % state["snap"], "total_element_count": len(els), "truncated": False,
                       "screenshot_width": 400 if a.get("include_screenshot") else None, "screenshot_height": 300 if a.get("include_screenshot") else None,
                       "window_bounds": {"x": 100, "y": 100, "width": 400, "height": 300}, "elements": els, "observations": obs}}
            elif name == "launch_app": r = {"structuredContent": {"pid": os.getpid(), "name": "Forms", "launch_state": {"requested": True, "process_running": True, "window_ready": True}, "windows": [window()]}}
            elif name == "bring_to_front": r = outcome("confirmed")
            elif name == "run_steps":
                # A web dropdown: a click, its entry key by key, Return.
                if os.path.exists(os.path.join(here, "batch-refused")): r = refuse("foreground_unavailable")
                else:
                    st = a["steps"]
                    typed = "".join(x["args"]["key"] for x in st if x["tool"] == "press_key" and x["args"]["key"] != "return")
                    if st[0]["tool"] == "click" and a.get("session") and a.get("delivery_mode") == "foreground":
                        match = [c for c in ["Small", "Medium", "Large", "Größe"] if c.lower().startswith(typed)]
                        if match: state["size"] = match[0]
                    r = {"structuredContent": {"executed": len(st), "failed_step": None, "ok": True, "total": len(st),
                         "steps": [{"index": i, "ok": True, "tool": x["tool"], "message": "Sent"} for i, x in enumerate(st)]}}
            else:
                row = token(a)
                if row == "stale": r = refuse("stale_element_token")
                elif name == "click" and row == 4: r = refuse("background_unavailable")
                elif name == "click" and row == 5:
                    time.sleep(5); r = outcome("unverifiable")
                elif name == "click":
                    if row == 1: state["saved"] = True
                    r = outcome("unverifiable")
                elif name == "type_text" and (row == 6 or (row is None and state.get("focus") == 6)):
                    # As in a web page: how many keys went is said only with an element.
                    state["focus"] = 6; state["notes"] = state.get("notes", "") + a["text"]
                    r = outcome("unverifiable", delivery=dict({"mode": "background"}, **({"delivered_count": len(a["text"])} if row == 6 else {})))
                elif name == "type_text":
                    state["focus"] = row
                    state["title"] += a["text"]
                    r = outcome("confirmed", delivery={"mode": "background", "delivered_count": len(a["text"])}, committed="unproven")
                elif name == "set_value" and row == 2:
                    state["title"] = a["value"]
                    r = outcome("confirmed")
                elif name == "set_value" and row == 6 and os.path.exists(os.path.join(here, "takes-label")):
                    # As TextEdit's text area: named after its text, no value.
                    state["notes_label"] = a["value"].replace("\n", " ")
                    r = outcome("confirmed", committed="unproven")
                elif name == "set_value" and row == 6:
                    # As BBEdit's text: taken and not shown, while something
                    # else in the window changes.
                    state["saved"] = True
                    r = outcome("confirmed" if os.path.exists(os.path.join(here, "set-confirmed")) else "unverifiable")
                elif name == "set_value":
                    if row == 3:
                        match = [c for c in ["Red", "Green", "Greek"] if c.lower() == a["value"].lower()]
                        state["color"] = match[0] if match else a["value"] + "…"
                    r = outcome("confirmed")
                elif name == "scroll" and a.get("direction") == "up": r = {"isError": True, "content": [{"type": "text", "text": "UIPI: target hwnd 0x7 is at High integrity"}]}
                else: r = outcome("unverifiable")
            print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)

        """";
}
