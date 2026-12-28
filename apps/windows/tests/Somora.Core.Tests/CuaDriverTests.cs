using System.Text.Json;
using Somora.Core.Platform;

namespace Somora.Core.Tests;

[Collection(OneAtATime.Name)]
public sealed class CuaParts : IDisposable
{
    private readonly TestFolder folder = new();
    public void Dispose() => folder.Dispose();

    private static CuaDriver.Element Element(long index, long? parent = null, double top = 0, bool shown = false) =>
        new() { Index = index, Role = shown ? "AXStaticText" : "AXGroup", Label = $"{index}", Parent = parent, IsShown = shown, Top = top };
    private static CuaDriver.Element Field(long index, string label, string? value = null, string role = "AXTextField") => new() { Index = index, Role = role, Label = label, Value = value, Depth = 1, Parent = 0 };
    private static CuaDriver.Outcome Outcome(string answer, bool front = false) => CuaDriver.OutcomeOf(JsonDocument.Parse(answer).RootElement, front);

    [Fact]
    public void DegradedCodes()
    {
        Assert.Equal("screen_locked", CuaDriver.Code("screen_locked: window_id 4 is on a locked screen"));
        Assert.Equal("px_capture_unavailable", CuaDriver.Code("px_capture_unavailable"));
        Assert.Null(CuaDriver.Code(null));
        Assert.Null(CuaDriver.Code(""));
    }

    private sealed class Programs(Func<int, ScreenProgram?> find) : IScreenSystem
    {
        public PersonInput Person { get; } = new() { Idle = () => 100, Front = () => null, TopWindow = (_, _) => null, LetGo = () => { } };
        public ScreenProgram? Program(int pid) => find(pid);
        public bool IsOutOfReach(int pid) => false;
        public string? Opener(string target) => null;
        public byte[]? Jpeg(byte[] picture) => null;
    }

    /// <summary>The app's own windows and those that cannot be told are never shown.</summary>
    [Fact]
    public void HiddenWindows()
    {
        static CuaDriver.Window Window(int pid) => new(1, pid, "", "", true, 1, true, false);
        bool IsHidden(string path, int parent = 4) => new DeviceScreen(new CuaDriver("none", "x"), null, new Programs(_ => new(path, parent))).IsHidden(Window(77));
        var screen = new DeviceScreen(new CuaDriver("none", "x"), null, new Programs(_ => null));
        Assert.True(screen.IsHidden(Window(Environment.ProcessId)));
        // No such program.
        Assert.True(screen.IsHidden(Window(99_999_999)));
        Assert.False(IsHidden(@"C:\Windows\System32\notepad.exe"));
        Assert.True(IsHidden(@"C:\Windows\System32\consent.exe"));
        Assert.True(IsHidden(@"C:\Windows\System32\CredentialUIBroker.exe"));
        // somora from another place, and what lies beside it.
        Assert.True(IsHidden(@"D:\try\Somora.exe"));
        Assert.True(IsHidden(Path.Combine(AppContext.BaseDirectory, "cua-driver.exe")));
        // The page in our window, not that of others.
        Assert.True(IsHidden(@"C:\Program Files\msedgewebview2.exe", Environment.ProcessId));
        Assert.False(IsHidden(@"C:\Program Files\msedgewebview2.exe"));
    }

    /// <summary>Every screen line stands on its own in the log.</summary>
    [Fact]
    public void ScreenLinesStand()
    {
        var repeats = new DeedRepeats();
        var start = DateTimeOffset.Now;
        var lines = new List<DeviceDeed>();
        for (var n = 0; n < 3; n++)
        {
            var deed = new DeviceDeed { Agent = "ada", Session = "main", Kind = "look", What = "window w41", Started = start.AddSeconds(n) };
            Assert.False(repeats.IsRepeat(deed, deed.Started));
            lines.AddRange(repeats.Add(deed with { Outcome = "looked at Forms", Ended = deed.Started }));
        }
        Assert.Equal(3, lines.Count);
    }

    [Fact]
    public void ShownTextAfterItsElement()
    {
        var all = CuaDriver.InOrder([Element(0), Element(1, 0), Element(2, 0)], [Element(-1, 1, 30, true), Element(-1, 1, 10, true), Element(-1, 9, 0, true)]);
        Assert.Equal(["e0", "e1", "t10", "t30", "e2", "t0"], all.Select(e => e.IsShown ? $"t{e.Top}" : $"e{e.Index}"));
    }

    /// <summary>Of two alike, one gone: the address does not move to the other.</summary>
    [Fact]
    public void TwoAlike()
    {
        static CuaDriver.Element Delete(long i) => Field(i, "Delete", role: "AXButton");
        Assert.Null(ScreenRules.Same(Delete(1), [Delete(1), Delete(2)], [Delete(5)]));
        Assert.Equal(6, ScreenRules.Same(Delete(2), [Delete(1), Delete(2)], [Delete(5), Delete(6)])?.Index);
        Assert.True(ScreenRules.HasEmoji("hi 🐨"));
        Assert.False(ScreenRules.HasEmoji("äöü ß – ok"));
    }

    [Fact]
    public void Keys()
    {
        static void Check(string text, string key, params string[] modifiers)
        {
            var found = ScreenRules.Keys(text);
            Assert.Equal(key, found?.Key);
            Assert.Equal(modifiers, found?.Modifiers);
        }
        // Mac's names, as the server's texts give them, are the keys that do the same here.
        Check("cmd+shift+s", "s", "ctrl", "shift");
        Check("Return", "return");
        Check("command+alt+left", "left", "ctrl", "alt");
        Check("option+f4", "f4", "alt");
        Check("ctrl+cmd+x", "x", "ctrl");
        Check("win+d", "d", "win");
        foreach (var none in new[] { "cmd+", "hyper+x", "cmd", "fn+f5", "win", "" }) Assert.Null(ScreenRules.Keys(none));
    }

    [Fact]
    public void Changes()
    {
        var (changed, removed) = ScreenRules.Changes([Field(1, "A", "x"), Field(2, "B"), Field(3, "C")], [Field(1, "A", "y"), Field(2, "B"), Field(3, "D")]);
        Assert.Equal(["A", "D"], changed.Select(e => e.Label));
        Assert.Equal(1, removed);
    }

    [Fact]
    public void ShowsTheValue()
    {
        Assert.True(ScreenRules.Shows("Hallo Test", "Hallo\n\nTest ", null));
        Assert.True(ScreenRules.Shows(new string('a', 200) + "…", new string('a', 300), null));
        Assert.True(ScreenRules.Shows("0.5", "0.50", null, number: true));
        Assert.False(ScreenRules.Shows("123", "00123", null));
        Assert.False(ScreenRules.Shows("abc…", "abcdef", null));
        Assert.False(ScreenRules.Shows("", "x", "Notes"));
        Assert.False(ScreenRules.Shows("Hallo", "Hallo Welt", null));
    }

    [Fact]
    public void KindsOfPrograms()
    {
        Assert.Equal(CuaDriver.ProgramKind.Name, ScreenRules.KindOf("Notepad"));
        Assert.Equal(CuaDriver.ProgramKind.Path, ScreenRules.KindOf(@"C:\Windows\notepad.exe"));
        Assert.Equal(CuaDriver.ProgramKind.PackagedApp, ScreenRules.KindOf("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"));
        Assert.Equal("notepad", CuaDriver.AppName(@"C:\Windows\notepad.exe", "Untitled"));
        Assert.Equal("Calculator", CuaDriver.AppName("ApplicationFrameHost.exe", "Calculator"));
        Assert.Equal("ApplicationFrameHost", CuaDriver.AppName("ApplicationFrameHost.exe", ""));
    }

    /// <summary>What Cua answers to a hand on Windows, where it says some things another way.</summary>
    [Fact]
    public void OutcomesOnWindows()
    {
        const CuaDriver.Effect refused = CuaDriver.Effect.Refused, unsure = CuaDriver.Effect.Unverifiable;
        static (CuaDriver.Effect, string?) Of(string answer) => Outcome(answer) is var o ? (o.Effect, o.Code) : default;
        Assert.Equal((refused, "needs-front"), Of("""{"isError":true,"structuredContent":{"code":"background_occluded","effect":"refused"}}"""));
        Assert.Equal((refused, "elevated"), Of("""{"isError":true,"structuredContent":{"code":"background_uipi_blocked","effect":"refused"}}"""));
        Assert.Equal((refused, "elevated"), Of("""{"isError":true,"content":[{"type":"text","text":"UIPI: target hwnd 0x1 is at High integrity"}]}"""));
        Assert.Equal((refused, "foreground_unavailable"), Of("""{"isError":true,"content":[{"type":"text","text":"foreground_unavailable: no input was sent"}]}"""));
        Assert.Equal((refused, "option_not_found"), Of("""{"isError":true,"structuredContent":{"code":"option_not_found","effect":"none"}}"""));
        Assert.Equal((refused, "no-menu-item"), Of("""{"isError":true,"structuredContent":{"refusal":{"code":"menu_path_unavailable","message":"x"}}}"""));
        // Not clear: sent, never refused or done.
        Assert.Equal((unsure, null), Of("""{"isError":true,"content":[{"type":"text","text":"text_delivery_stalled: 3 of 9"}]}"""));
        Assert.Equal((unsure, "write_not_applied"), Of("""{"isError":true,"structuredContent":{"code":"write_not_applied","effect":"mismatch"}}"""));
        Assert.Equal((unsure, null), Of("""{"content":[{"type":"text","text":"Set value."}]}"""));
        Assert.Equal((CuaDriver.Effect.Confirmed, null), Of("""{"structuredContent":{"effect":"confirmed","code":"x"}}"""));
        Assert.Equal(unsure, Outcome("""{"isError":true,"structuredContent":{"effect":"confirmed"}}""").Effect);
    }

    [Theory]
    [InlineData("Edit", "AXTextField")]
    [InlineData("ComboBox", "AXPopUpButton")]
    [InlineData("Text", "AXStaticText")]
    [InlineData("Hyperlink", "AXLink")]
    [InlineData("SplitButton", "AXSplitButton")]
    [InlineData("AXButton", "AXButton")]
    public void Roles(string windows, string mac) => Assert.Equal(mac, CuaDriver.Role(windows));

    private string Script(string text)
    {
        var script = folder["cua-driver"];
        File.WriteAllText(script, text);
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(script, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return script;
    }

    /// <summary>Against a stand-in for cua-driver that speaks MCP the same way.</summary>
    [DeviceFact]
    public async Task SpeaksMcp()
    {
        var cua = new CuaDriver(Script(FakeCua), "ai.somora.test");
        var windows = await cua.Windows();
        Assert.Equal([7, 8], windows.Select(w => w.Id));
        Assert.True(windows[0] is { App: "Forms", Order: 0, HasSize: true } && !windows[1].HasSize);
        var look = await cua.LookAt(windows[0], "Title", true, 640, "s1");
        Assert.Equal(["New Entry", "Title", "Shown text"], look.Elements.Select(e => e.Label));
        Assert.Equal("Lunch", look.Elements[1].Value);
        Assert.Equal("jpeg"u8.ToArray(), look.Picture);
        Assert.True(look is { Width: 640, Total: 2, IsTruncated: false });
        // What Cua was asked, as it was asked, and with telemetry off.
        var asked = File.ReadAllText(folder["asked"]);
        Assert.Contains("\"query\":\"Title\"", asked);
        Assert.Contains("\"max_image_dimension\":640", asked);
        Assert.Contains("env:false,false,false", asked);
        // JPEG: since 0.87.0 Windows' Cua takes the format (0.79.3 refused a request with it).
        Assert.Contains("\"screenshot_format\":\"jpeg\"", asked);
        Assert.True(await cua.IsRunning);
        await cua.Stop();
        Assert.False(await cua.IsRunning);
        // Needed again: it starts again.
        Assert.Equal(2, (await cua.Windows()).Count);
        Assert.True(await cua.IsRunning);
        await cua.Stop();
    }

    /// <summary>A Cua that does not answer its first greeting is ended; the next request starts
    /// another one.</summary>
    [DeviceFact]
    public async Task StuckAtTheStart()
    {
        var once = FakeCua.Replace("for line in sys.stdin:", """
            if not os.path.exists(os.path.join(os.path.dirname(sys.argv[0]), 'once')):
                open(os.path.join(os.path.dirname(sys.argv[0]), 'once'), 'w').close()
                import time; time.sleep(30)
            for line in sys.stdin:
            """, StringComparison.Ordinal);
        var cua = new CuaDriver(Script(once), "ai.somora.test", TimeSpan.FromSeconds(1));
        var clock = System.Diagnostics.Stopwatch.StartNew();
        Assert.Equal("Cua did not answer in time.", (await Assert.ThrowsAsync<CuaDriver.Failure>(() => cua.Windows())).Message);
        Assert.True(clock.Elapsed.TotalSeconds < 5);
        Assert.Equal(2, (await cua.Windows()).Count);
        await cua.Stop();
    }

    /// <summary>One that is missing or ends at once is said, not waited for.</summary>
    [DeviceFact]
    public async Task NoCua()
    {
        Assert.StartsWith("Cua could not be started: ", (await Assert.ThrowsAsync<CuaDriver.Failure>(() => new CuaDriver(folder["none"], "x").Windows())).Message, StringComparison.Ordinal);
        Assert.Equal("Cua ended (code 3).", (await Assert.ThrowsAsync<CuaDriver.Failure>(() => new CuaDriver(Script("#!/bin/sh\nread line\nexit 3\n"), "x").Windows())).Message);
    }

    /// <summary>Elements as Cua describes them on Windows, and its PNG.</summary>
    [DeviceFact]
    public async Task LooksOnWindows()
    {
        const string elements = """
            [{"element_index": 0, "role": "Window", "label": "Forms", "depth": 0},
             {"element_index": 1, "role": "CheckBox", "label": "Keep", "selected": True, "depth": 1},
             {"element_index": 2, "role": "RadioButton", "label": "Never", "selected": False, "depth": 1},
             {"element_index": 3, "role": "Edit", "label": "Password", "is_password": True, "depth": 1},
             {"element_index": 4, "role": "Document", "label": "Text", "actions": ["set_value"], "depth": 1},
             {"element_index": 5, "role": "Document", "label": "Page", "actions": ["set_value"], "in_web_content": True, "depth": 1}]
            """;
        var fake = FakeCua.Replace("anBlZw==", "iVBORw0KGgo=", StringComparison.Ordinal).Replace("\"elements\": [{\"element_index\": 0, \"role\": \"AXWindow\", \"title\": \"New Entry\", \"depth\": 0}, {\"element_index\": 1, \"role\": \"AXTextField\", \"label\": \"Title\", \"value\": \"Lunch\", \"depth\": 1, \"parent_index\": 0}]", $"\"screenshot_error\": \"cannot capture minimized window 0x7\", \"elements\": {elements}", StringComparison.Ordinal);
        var window = new CuaDriver.Window(7, 1, "Forms", "", true, 1, true, false);
        var cua = new CuaDriver(Script(fake), "x", null, _ => [1, 2, 3]);
        var look = await cua.LookAt(window, null, true, 640, "s1");
        Assert.Equal([("AXWindow", null), ("AXCheckBox", "1"), ("AXRadioButton", "0"), ("AXSecureTextField", null), ("AXTextArea", null), ("AXWebArea", null)], look.Elements.Where(e => !e.IsShown).Select(e => (e.Role, e.Value)));
        Assert.Equal("minimized", look.PictureError);
        Assert.Equal([1, 2, 3], look.Picture);
        Assert.Equal("image/jpeg", look.Mime);
        await cua.Stop();
        // One that could not be made smaller goes as it is, under its own name.
        cua = new CuaDriver(Script(fake), "x", null, _ => null);
        Assert.Equal("image/png", (await cua.LookAt(window, null, true, 640, "s1")).Mime);
        await cua.Stop();
    }

    private const string FakeCua = """"
        #!/usr/bin/python3 -I
        import json, os, sys
        out = open(os.path.join(os.path.dirname(sys.argv[0]), "asked"), "a")
        out.write("env:%s,%s,%s\n" % (os.environ.get("CUA_DRIVER_RS_TELEMETRY_ENABLED"), os.environ.get("CUA_TELEMETRY_ENABLED"), os.environ.get("CUA_DRIVER_RS_UPDATE_CHECK")))
        for line in sys.stdin:
            m = json.loads(line)
            out.write(line); out.flush()
            if "id" not in m: continue
            p = m.get("params", {})
            r = {}
            if m["method"] == "initialize": r = {"protocolVersion": "2025-06-18", "capabilities": {}}
            elif p.get("name") == "list_windows":
                r = {"content": [{"type": "text", "text": "2 windows"}], "structuredContent": {"windows": [
                    {"window_id": 7, "pid": 1, "app_name": "Forms", "title": "New Entry", "is_on_screen": True, "z_index": 0, "bounds": {"x": 0, "y": 0, "width": 400, "height": 300}},
                    {"window_id": 8, "pid": 1, "app_name": "Forms", "title": "", "is_on_screen": False, "z_index": None, "bounds": {"x": 0, "y": 0, "width": 0, "height": 0}}]}}
            elif p.get("name") == "get_window_state":
                a = p["arguments"]
                r = {"content": [{"type": "image", "mimeType": "image/jpeg", "data": "anBlZw=="}, {"type": "text", "text": "window"}],
                     "structuredContent": {"window_title": "New Entry", "total_element_count": 2, "truncated": False, "screenshot_width": a["max_image_dimension"], "screenshot_height": 480,
                       "elements": [{"element_index": 0, "role": "AXWindow", "title": "New Entry", "depth": 0}, {"element_index": 1, "role": "AXTextField", "label": "Title", "value": "Lunch", "depth": 1, "parent_index": 0}],
                       "observations": [{"role": "AXStaticText", "label": "Shown text", "parent_index": 1, "depth": 2}]}}
            print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)

        """";

    /// <summary>Cua says why it refused in two places: menus in `refusal`, input in the
    /// background beside the effect. Both reach the agent, as on a Mac (2026-12-26: type into
    /// a background WhatsApp and Chrome came back as a bare "refused").</summary>
    [Fact]
    public void RefusalCodes()
    {
        static string Beside(string code) => $$$"""{"isError":true,"structuredContent":{"code":"{{{code}}}","effect":"refused","pid":1,"window_id":2,"reason":"…"}}""";
        Assert.Equal((CuaDriver.Effect.Refused, "needs-front"), (Outcome(Beside("background_unavailable")).Effect, Outcome(Beside("background_unavailable")).Code));
        Assert.Equal("needs-front", Outcome(Beside("browser_field_needs_keystrokes")).Code);
        Assert.Equal("no-focus", Outcome(Beside("target_focus_unconfirmed")).Code);
        Assert.Equal("element_disabled", Outcome(Beside("element_disabled")).Code);
        Assert.Equal("no-focus", Outcome("""{"structuredContent":{"code":"target_focus_unconfirmed","effect":"refused"}}""").Code);
        Assert.Equal("no-menu-item", Outcome("""{"isError":true,"structuredContent":{"refusal":{"code":"menu_item_disabled","message":"x"}}}""").Code);
        Assert.Equal("refused", Outcome("""{"structuredContent":{"effect":"refused"}}""").Code);
        // A code beside an effect that is no refusal is not taken as a reason.
        Assert.Null(Outcome("""{"structuredContent":{"effect":"partial","code":"type_text_incomplete"}}""").Code);
    }
}
