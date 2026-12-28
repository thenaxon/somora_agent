using System.Text;
using System.Text.Json;

namespace Somora.Core.Tests;

public class Addresses
{
    private static string? Url(string text) => ServerAddress.Parse(text)?.Url.OriginalString;

    [Fact]
    public void TypedAddresses()
    {
        Assert.Equal("http://somora.example:18737", Url("somora.example"));
        Assert.Equal("http://192.0.2.7:9000", Url(" 192.0.2.7:9000 "));
        Assert.Equal("https://somora.example", Url("https://somora.example/web/"));
        Assert.Null(ServerAddress.Parse("http://127.0.0.1:18737")!.Key);
        foreach (var bad in new[] { "", "  ", "ftp://somora.example", "http://", "file:///etc/hosts" }) Assert.Null(ServerAddress.Parse(bad));
    }

    /// <summary>Not in the Swift tests: what URLComponents does there.</summary>
    [Fact]
    public void Corners()
    {
        // A usual port that was named stays, and so does how the host is written.
        Assert.Equal("http://Somora.example:80", Url("HTTP://Somora.example:80/x?y"));
        Assert.Equal("http://[::1]:18737", Url("[::1]"));
        Assert.Equal("https://somora.example", Url("https://ada:secret@somora.example/"));
        foreach (var bad in new[] { "::1", "somora.example:port", "somora.example:70000", "a b" }) Assert.Null(ServerAddress.Parse(bad));
    }

    [Fact]
    public void KeyLink()
    {
        var a = ServerAddress.Parse("https://somora.example:18737/web/#key=abc-123_X")!;
        Assert.Equal("https://somora.example:18737", a.Url.OriginalString);
        Assert.Equal("abc-123_X", a.Key);
        Assert.Null(ServerAddress.Parse("http://somora.example/web/#key=")!.Key);
        Assert.Equal("a+b/c", ServerAddress.Parse("http://somora.example/#x=1&key=a+b%2Fc")!.Key);
    }

    [Fact]
    public void OwnPages()
    {
        var server = new Uri("https://somora.example");
        Assert.True(ServerAddress.IsSame(new Uri("https://SOMORA.example:443/web/"), server));
        Assert.False(ServerAddress.IsSame(new Uri("http://somora.example/web/"), server));
        Assert.False(ServerAddress.IsSame(new Uri("https://somora.example.evil.test/"), server));
        Assert.False(ServerAddress.IsSame(new Uri("https://somora.example@evil.test/"), server));
        Assert.False(ServerAddress.IsSame(new Uri("about:blank"), server));
    }
}

public class Views
{
    [Fact]
    public void AddressThereAndBack()
    {
        var server = new Uri("http://127.0.0.1:18737");
        foreach (var view in new SingleView[] { new SingleView.Chat("ada", "20260923-130655_plan"), new SingleView.File("/home/ada/a+b & c/Übersicht #1?.md"), new SingleView.Panel("media") })
        {
            var url = view.Url(server);
            Assert.Equal("/web/", url.AbsolutePath);
            Assert.DoesNotContain("+", url.OriginalString);
            Assert.Equal(view, SingleView.FromUrl(url));
        }
        Assert.Null(SingleView.FromUrl(new Uri("http://h/web/")));
        Assert.Equal(new SingleView.Chat("ada", "main"), SingleView.FromUrl(new Uri("http://h/web/?view=chat&agent=ada")));
        Assert.Null(SingleView.FromUrl(new Uri("http://h/web/?view=chat&agent=ada&session=")));
        Assert.Equal("http://127.0.0.1:18737/web/?view=file&path=/a%20b", new SingleView.File("/a b").Url(server).OriginalString);
        // A desktop window by its name; nothing else gets through as one.
        using (var ok = JsonDocument.Parse("""{"view":"panel","panel":"projects"}""")) Assert.Equal(new SingleView.Panel("projects"), SingleView.FromMessage(ok.RootElement));
        foreach (var bad in new[] { "", "Media", "../x", "a b", "media?x=1", new string('a', 41), "media\n" })
        {
            using var message = JsonDocument.Parse(JsonSerializer.Serialize(new { view = "panel", panel = bad }));
            Assert.Null(SingleView.FromMessage(message.RootElement));
        }
        Assert.True(new SingleView.Panel("media").IsSame(new SingleView.Panel("media")));
        Assert.False(new SingleView.Panel("media").IsSame(new SingleView.Panel("sessions")));
    }

    /// <summary>As windows are remembered.</summary>
    [Fact]
    public void Stored()
    {
        SingleView[] views = [new SingleView.Chat("ada", "main"), new SingleView.File("/a")];
        var text = JsonSerializer.Serialize(views, Json.Options);
        Assert.Equal("""[{"view":"chat","agent":"ada","session":"main"},{"view":"file","path":"/a"}]""", text);
        Assert.Equal(views, JsonSerializer.Deserialize<SingleView[]>(text, Json.Options));
    }

    [Fact]
    public void SameSession()
    {
        Assert.True(Session.IsSame("20260923-130655_final-0923", "final-0923"));
        Assert.False(Session.IsSame("20260923-130655_cockpit-final-0923", "final-0923"));
        Assert.False(Session.IsSame("release_plan", "plan"), "a name may hold an underscore");
        Assert.False(Session.IsSame("20260923-130655_review_main", "main"));
        Assert.False(Session.IsSame("20260923-130655_plan", "20260924-130655_plan"));
        Assert.Equal("plan", Session.Name("20260923-130655_plan"));
        Assert.False(new SingleView.Chat("ada", "main").IsSame(new SingleView.Chat("bob", "main")));
        Assert.True(new SingleView.Chat("ada", "plan").IsSame(new SingleView.Chat("ada", "20260923-130655_plan")));
    }
}

public class Messages
{
    private static PageMessage? Read(string json)
    {
        using var document = JsonDocument.Parse(json);
        return PageMessage.Parse(document.RootElement);
    }

    [Fact]
    public void Known()
    {
        Assert.Equal(new PageMessage.DesktopReady(), Read("""{"type":"desktopReady"}"""));
        Assert.Equal(new PageMessage.OpenChat("ada", "main"), Read("""{"type":"openChat","agent":"ada","session":"main"}"""));
        Assert.Equal(new PageMessage.SessionChanged("ada", "main"), Read("""{"type":"sessionChanged","agent":"ada","session":"main"}"""));
        Assert.Equal(new PageMessage.OpenTerminal(null, null), Read("""{"type":"openTerminal"}"""));
        Assert.Equal(new PageMessage.OpenTerminal(null, "box"), Read("""{"type":"openTerminal","target":"box"}"""));
        Assert.Equal(new PageMessage.OpenTerminal("build", "box"), Read("""{"type":"openTerminal","tmux":"build","target":"box"}"""));
        Assert.Equal(new PageMessage.OpenWindow(new SingleView.File("/a"), "a", 500, null, null), Read("""{"type":"openWindow","view":{"view":"file","path":"/a"},"title":"a","width":500}"""));
        Assert.Equal(new PageMessage.OpenWindow(new SingleView.Chat("ada", "main"), "somora", null, null, "{}"), Read("""{"type":"openWindow","view":{"view":"chat","agent":"ada","session":"main"},"width":"wide","draft":"{}"}"""));
        Assert.Equal(new PageMessage.OpenBrowser("b1", "b1"), Read("""{"type":"openBrowser","id":"b1"}"""));
        Assert.Equal(new PageMessage.Preference("somora.theme", "dark"), Read("""{"type":"preference","key":"somora.theme","value":"dark"}"""));
        Assert.Equal(new PageMessage.Preference("somora-chat-zoom", null), Read("""{"type":"preference","key":"somora-chat-zoom","value":null}"""));
    }

    [Fact]
    public void Refused()
    {
        var many = new string('x', 500);
        foreach (var bad in new[]
        {
            "\"openTerminal\"", "null", "[]", "{}", """{"type":1}""",
            """{"type":"run","command":"ls"}""",
            """{"type":"openChat","agent":"ada"}""",
            // A broken name is no shell.
            """{"type":"openTerminal","tmux":""}""", """{"type":"openTerminal","target":""}""", """{"type":"openTerminal","tmux":null}""", """{"type":"openTerminal","tmux":5}""", """{"type":"openTerminal","tmux":"\ud800"}""",
            $$"""{"type":"openTerminal","tmux":"{{many}}"}""",
            """{"type":"openWindow","view":{"view":"desktop"}}""", """{"type":"openWindow","view":"chat"}""",
            """{"type":"preference","key":"somora-web-layout","value":"{}"}""",
            """{"type":"preference","key":"somora.theme","value":""}""",
        }) Assert.True(Read(bad) is null, bad);
    }

    /// <summary>Limits count bytes, not letters; a draft too long is left out alone.</summary>
    [Fact]
    public void Limits()
    {
        Assert.NotNull(Read($$"""{"type":"openChat","agent":"{{new string('ü', 100)}}","session":"s"}"""));
        Assert.Null(Read($$"""{"type":"openChat","agent":"{{new string('ü', 101)}}","session":"s"}"""));
        var opened = Assert.IsType<PageMessage.OpenWindow>(Read($$"""{"type":"openWindow","view":{"view":"file","path":"/a"},"draft":"{{new string('x', 1_000_001)}}"}"""));
        Assert.Null(opened.Draft);
    }
}

public class Events
{
    private static SessionRef Ada(string session) => new("ada", session);

    [Fact]
    public void Stream()
    {
        var parser = new EventStreamParser();
        var events = Encoding.UTF8.GetBytes("event: status\ndata: {}\n\n: note\n\nevent: turn\r\ndata: {\"agent\":\"ada\",\"session\":\"main\",\"unreadAt\":\"2\"}\r\n\r\ndata: a\ndata: ü\n\nevent: half\ndata: x")
            .Select(parser.Feed).OfType<EventStreamParser.Event>().ToList();
        Assert.Equal(3, events.Count);
        Assert.Equal(new ActivityEvent.Connected(), ActivityEvent.Parse(events[0]));
        Assert.Equal(new ActivityEvent.Turn(Ada("main"), "2"), ActivityEvent.Parse(events[1]));
        Assert.Equal(new("message", "a\nü"), events[2]);
        Assert.Null(ActivityEvent.Parse(new("streaming", "null")));
        Assert.Null(ActivityEvent.Parse(new("something-new", "{}")));
    }

    [Fact]
    public void Kinds()
    {
        static ActivityEvent? Read(string name, string more) => ActivityEvent.Parse(new(name, $$"""{"agent":"ada","session":"main",{{more}}}"""));
        Assert.Equal(new ActivityEvent.Streaming(Ada("main"), true), Read("streaming", "\"phase\":\"start\""));
        Assert.Equal(new ActivityEvent.Streaming(Ada("main"), false), Read("streaming", "\"phase\":\"end\",\"more\":[1]"));
        Assert.Null(Read("streaming", "\"phase\":\"middle\""));
        Assert.Equal(new ActivityEvent.Seen(Ada("main"), "3"), Read("seen", "\"seenAt\":\"3\""));
        Assert.Null(Read("turn", "\"unreadAt\":null"));
        Assert.Null(Read("turn", "\"unreadAt\":5"));
        Assert.Equal(new ActivityEvent.QuestionOpen(Ada("main"), "q", "?"), Read("question", "\"phase\":\"open\",\"questionId\":\"q\",\"question\":\"?\""));
        Assert.Equal(new ActivityEvent.QuestionClosed(Ada("main"), null), Read("question", "\"phase\":\"closed\""));
        Assert.Equal(new ActivityEvent.Heartbeat(), ActivityEvent.Parse(new("heartbeat", "")));
        Assert.Equal(new ActivityEvent.Card(), ActivityEvent.Parse(new("card", "x")));
    }

    [Fact]
    public void Marks()
    {
        SessionRef main = Ada("main"), plan = Ada("plan");
        var a = new Activity();
        a.Apply(new ActivityEvent.Streaming(main, true));
        Assert.Equal("main", a.SessionToOpen("ada"));
        a.Apply(new ActivityEvent.Turn(plan, "2026-01-02"));
        Assert.Equal([plan], a.Unread);
        Assert.Equal("plan", a.SessionToOpen("ada"));
        // The list was read before the event: it must not take the mark back.
        a.Merge(new Dictionary<SessionRef, Activity.Marks> { [plan] = new("2026-01-01", "2026-01-01"), [main] = new() });
        Assert.Equal([plan], a.Unread);
        a.Apply(new ActivityEvent.Seen(plan, "2026-01-03"));
        Assert.Empty(a.Unread);
        // New while the list was on its way: kept. Gone from the next one: gone.
        var fresh = Ada("new");
        a.ListIsAskedFor();
        a.Apply(new ActivityEvent.Turn(fresh, "2026-01-04"));
        a.Merge(new Dictionary<SessionRef, Activity.Marks> { [main] = new(), [plan] = new() });
        Assert.Equal([fresh], a.Unread);
        a.ListIsAskedFor();
        a.Merge(new Dictionary<SessionRef, Activity.Marks> { [main] = new(), [plan] = new() });
        Assert.Empty(a.Unread);
        a.Apply(new ActivityEvent.QuestionOpen(main, "q", "?"));
        Assert.Equal("main", a.SessionToOpen("ada"));
        a.Apply(new ActivityEvent.Connected());
        Assert.Empty(a.Working);
        Assert.Empty(a.Asking);
        Assert.Equal("main", a.SessionToOpen("bob"));
    }

    [Fact]
    public void WhichSessionAndWhatState()
    {
        SessionRef old = Ada("20261201-090000_zeta"), fresh = Ada("20261220-090000_alpha");
        var a = new Activity();
        a.Apply(new ActivityEvent.Turn(old, "2026-12-21T10:00:00Z"));
        a.Apply(new ActivityEvent.Turn(fresh, "2026-12-21T09:00:00Z"));
        // The newest reply, not the id that sorts last.
        Assert.Equal(old.Session, a.SessionToOpen("ada"));
        a.Apply(new ActivityEvent.Streaming(fresh, true));
        // Working does not hide unread.
        Assert.Equal(["working", "unread"], a.States("ada"));
        Assert.Equal(["working", "unread"], a.States("ada", fresh.Session));
        Assert.Empty(a.States("bob"));
    }

    [Fact]
    public void Copies()
    {
        var a = new Activity();
        a.Apply(new ActivityEvent.Turn(Ada("main"), "1"));
        var before = a.Copy();
        Assert.Equal(before, a);
        a.Apply(new ActivityEvent.Seen(Ada("main"), "2"));
        Assert.NotEqual(before, a);
        Assert.Single(before.Unread);
    }

    [Fact]
    public void RecentSessions()
    {
        var picked = RecentSession.Pick([
            new("main", "main", true, "2026-12-23"),
            new("a", "alpha", false, "2026-12-20"),
            new("b", null, false, "2026-12-22"),
            new("c", "gamma", false, null),
            new("d", "delta", false, "2026-12-21"),
        ]);
        Assert.Equal(["b", "d", "a"], picked.Select(s => s.Id));
        Assert.Equal("b", picked[0].Title);
        Assert.Equal("delta", picked[1].Title);
    }

    [Fact]
    public void ServerVersions()
    {
        Assert.True(ServerVersion.Satisfies("2026.1221.4", "2026.1221.4"));
        Assert.True(ServerVersion.Satisfies("2026.1221.10", "2026.1221.4"));
        Assert.True(ServerVersion.Satisfies("2027.105.1", "2026.1221.4"));
        Assert.False(ServerVersion.Satisfies("2026.1217.1", "2026.1221.4"));
        Assert.False(ServerVersion.Satisfies("2026.930.9", "2026.1221.4"));
        Assert.False(ServerVersion.Satisfies(null, "2026.1221.4"));
        Assert.True(ServerVersion.Satisfies("2026.1221.4", "0"));
        Assert.Equal([2026, 12, 0], ServerVersion.Parts("2026.12beta.x"));
    }

    [Fact]
    public void Replies()
    {
        static HistoryEvent E(string kind, string text, string? from = null) => new(kind, text, from);
        Assert.Equal("Done see plan now", ReplyNotice.Text([E("user_message", "hi"), E("tool_call", ""), E("assistant_message", "## Done\n\n- see [plan](/x) **now**"), E("turn_end", "")]));
        // Between agents.
        Assert.Null(ReplyNotice.Text([E("user_message", "hi", "bob"), E("assistant_message", "ok")]));
        // Nothing said yet.
        Assert.Null(ReplyNotice.Text([E("assistant_message", "old"), E("user_message", "hi")]));
        Assert.Null(ReplyNotice.Text([E("user_message", "hi"), E("assistant_message", " ")]));
        Assert.Null(ReplyNotice.Text([]));
        Assert.Equal(240, ReplyNotice.Plain(string.Concat(Enumerable.Repeat("wort ", 100))).Length);
        Assert.Equal("Run: … then 2 * 3", ReplyNotice.Plain("Run:\n```sh\nrm x\n```\nthen 2 * 3"));
        // Never cut inside of what looks like one character.
        Assert.Equal(string.Concat(Enumerable.Repeat("👩‍💻", 239)) + "…", ReplyNotice.Plain(string.Concat(Enumerable.Repeat("👩‍💻", 300))));
        Assert.Equal("bob", JsonSerializer.Deserialize<HistoryEvent>("""{"kind":"user_message","from_agent":"bob","seq":1}""", Json.Options)!.FromAgent);
    }

    [Fact]
    public void Inbox()
    {
        static InboxEntry E(string key, double at, double? read = null) => new(key, key, "", at, ReadAt: read);
        var inbox = new InboxAnnouncer();
        // There before the app.
        Assert.Empty(inbox.News([E("a", 1)]));
        Assert.Equal(["b"], inbox.News([E("a", 1), E("b", 2), E("c", 2, read: 3)]).Select(e => e.Key));
        Assert.Empty(inbox.News([E("a", 1), E("b", 2)]));
        // Came back.
        Assert.Equal(["b"], inbox.News([E("b", 9)]).Select(e => e.Key));
        Assert.Equal(("home lab", "HL-3"), (E("c", 1) with { Url = "somora:card/home%20lab/HL-3" }).Card);
        Assert.Null((E("c", 1) with { Url = "https://example.com" }).Card);
        var read = JsonSerializer.Deserialize<InboxEntry>("""{"key":"k","title":"t","text":"x","url":null,"firstSeen":1766600000000,"readAt":null,"more":{}}""", Json.Options)!;
        Assert.True(read.WantsAttention);
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<InboxEntry>("""{"key":"k","title":"t","text":"x"}""", Json.Options));
    }
}

public class Terminals
{
    [Fact]
    public void Addresses()
    {
        Assert.Equal("wss://somora.example:18737/terminal/attach", new TerminalAccess(new Uri("https://somora.example:18737")).AttachUrl.OriginalString);
        var shell = new TerminalAccess(new Uri("http://h:1"), Target: "box");
        Assert.Equal("ws://h:1/terminal/attach?target=box", shell.AttachUrl.OriginalString);
        Assert.Equal("shell on box · somora", shell.Title);
        var remote = new TerminalAccess(new Uri("http://h:1"), Tmux: "a+b c", Target: "box");
        Assert.Equal("ws://h:1/tmux/attach?session=a%2Bb%20c&target=box&grow=1", remote.AttachUrl.OriginalString);
        Assert.Equal("a+b c on box · somora", remote.Title);
        Assert.Equal("build · somora", new TerminalAccess(new Uri("http://h:1"), Tmux: "build").Title);
    }

    [Fact]
    public void Handover()
    {
        var access = new TerminalAccess(new Uri("http://h:1"), "k", "build", IsHere: true);
        var text = JsonSerializer.Serialize(access, Json.Options);
        Assert.Equal("""{"server":"http://h:1","key":"k","tmux":"build","isHere":true}""", text);
        Assert.Equal(access, JsonSerializer.Deserialize<TerminalAccess>(text, Json.Options));
    }

    [Fact]
    public void TicketsWorkOnce()
    {
        var book = new TicketBook();
        var access = new TerminalAccess(new Uri("http://h:1"), "k");
        var ticket = book.Issue(access);
        Assert.Null(book.Redeem("other"));
        Assert.Equal(access, book.Redeem(ticket));
        Assert.Null(book.Redeem(ticket));
        Assert.Null(book.Redeem(book.Issue(access, DateTimeOffset.UtcNow.AddSeconds(-61))));
    }

    [Fact]
    public void Endings()
    {
        Assert.Equal("", TerminalEnd.Final(1000, ""));
        Assert.Equal("no such session", TerminalEnd.Final(1008, "no such session"));
        Assert.Equal("The terminal could not start.", TerminalEnd.Final(1011, ""));
        foreach (var code in new[] { 1006, 1001, 4000, 4001, 4002 }) Assert.Null(TerminalEnd.Final(code, "x"));
        Assert.Equal([1, 2, 4, 8, 15, 15], new[] { 1, 2, 3, 4, 5, 99 }.Select(n => (int)TerminalEnd.RetryDelay(n).TotalSeconds));
    }
}

public class KeyFileTests
{
    [Fact]
    public void KeepsOneKeyPerServerForItsOwnerOnly()
    {
        using var root = new TestFolder();
        var folder = Path.Combine(root.Path, "keys");
        var file = new KeyFile(Path.Combine(folder, "keys.json"));
        Uri a = new("https://a.example:1"), b = new("https://b.example:1");
        Assert.Null(file.Key(a));
        file.Set("one", a);
        file.Set("two", b);
        file.Set("three", a);
        Assert.Equal("three", file.Key(a));
        Assert.Equal("two", file.Key(b));
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file.Path));
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(folder));
            Assert.Equal("""{"https://a.example:1":"three","https://b.example:1":"two"}""", File.ReadAllText(file.Path));
        }
        file.Set(null, a);
        Assert.Null(file.Key(a));
        Assert.Equal("two", file.Key(b));
        Assert.Equal(["keys.json"], Directory.GetFileSystemEntries(folder).Select(Path.GetFileName));
        File.WriteAllText(file.Path, "not json");
        Assert.Null(file.Key(b));
    }
}
