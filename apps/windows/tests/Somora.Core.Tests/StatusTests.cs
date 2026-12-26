using Somora.App;
using Monitor = Somora.App.Monitor;

namespace Somora.Core.Tests;

/// <summary>What the monitor knows, what the tray says of it, and what becomes a notice.</summary>
public class Status
{
    private static readonly Uri server = new("http://somora.example:18737");
    private static readonly SessionRef plan = new("ada", "20260923-130655_plan");

    private sealed class Notices : INotices
    {
        public List<Notice> Posted { get; } = [];
        public List<string> Log { get; } = [];
        public void Post(Notice notice) { Posted.Add(notice); Log.Add($"{notice.Kind} {notice.Name}"); }
        public void Clear(string kind, SessionRef about) => Log.Add($"clear {kind} {Notice.NameOf(about)}");
    }

    /// <summary>A server that says what these hold.</summary>
    private sealed class Scene
    {
        public string Events = "";
        public string Sessions = """{"sessions":[]}""";
        public string Agents = """[{"name":"ada","icon":"🦊","role":"x"},{"name":"bob"}]""";
        public string Inbox = """{"entries":[]}""";
        public string History = """{"events":[{"kind":"user_message","text":"hi"},{"kind":"assistant_message","text":"**Done.**"}]}""";
        public HashSet<SessionRef> Front { get; } = [];
        public Notices Notices { get; } = new();
        public Stand Stand { get; }
        public Monitor Monitor { get; }
        public Announcer Announcer { get; }
        public int Changes { get; private set; }

        public Scene()
        {
            Stand = new Stand(path => path switch
            {
                "/auth/status" => (200, """{"auth":"off"}"""),
                "/version" => (200, """{"version":"2026.1224.2"}"""),
                "/activity/stream" => (200, "event: status\ndata: {}\n\n" + Events),
                "/sessions" => (200, Sessions),
                "/agents" => (200, Agents),
                "/inbox" => (200, Inbox),
                "/chat/history" => (200, History),
                _ when path.EndsWith("/seen", StringComparison.Ordinal) => (200, "{}"),
                _ => (404, ""),
            });
            Monitor = new Monitor(new ServerClient(server, "x", Stand));
            Announcer = new Announcer(Monitor, Notices, about => Task.FromResult(Front.Contains(about)), TimeSpan.FromMilliseconds(50));
            Monitor.OnChange = () => Changes++;
            Monitor.OnEvent = Announcer.Handle;
        }

        public static string Event(string name, SessionRef about, string more = "") => $$"""
            event: {{name}}
            data: {"agent":"{{about.Agent}}","session":"{{about.Session}}"{{more}}}


            """;

        /// <summary>Connects, and waits until the lists are read.</summary>
        public async Task Connect()
        {
            Monitor.Connect();
            Assert.True(await Wait.Until(() => Stand.Asked.Any(a => a.StartsWith("GET /inbox", StringComparison.Ordinal))));
            await Task.Delay(50);
        }

        public Task Settle() => Task.Delay(400);
    }

    private const string Turned = ""","unreadAt":"2026-12-25T10:00:00Z" """;

    [Fact]
    public Task FollowsTheServer() => OneThread.Run(async () =>
    {
        var scene = new Scene
        {
            Events = Scene.Event("streaming", new("bob", "main"), ""","phase":"start" """) + Scene.Event("question", plan, ""","phase":"open","questionId":"q","question":"Which?" """),
            Sessions = """
                {"sessions":[
                {"agent":"ada","sessionId":"main","isMain":true,"unreadAt":"2026-12-25T09:00:00Z","seenAt":"2026-12-25T09:30:00Z"},
                {"agent":"ada","sessionId":"20260923-130655_plan","slug":"plan","lastActivity":"2","unreadAt":"2026-12-25T09:00:00Z"},
                {"agent":"ada","sessionId":"b","slug":"b","lastActivity":"4"},
                {"agent":"ada","sessionId":"c","slug":"c","lastActivity":"3"},
                {"agent":"ada","sessionId":"d","lastActivity":"1"}]}
                """,
        };
        Assert.Equal((TrayLook.Offline, "somora, not connected"), TrayMenu.Symbol(scene.Monitor));
        await scene.Connect();
        var monitor = scene.Monitor;
        Assert.Equal([new AgentInfo("ada", "🦊"), new AgentInfo("bob")], monitor.Agents);
        Assert.Equal(["b", "c", "plan"], monitor.Recent["ada"].Select(s => s.Title));
        Assert.Equal(["asks a question", "unread"], monitor.Activity.States("ada"));
        Assert.Equal(["working"], monitor.Activity.States("bob"));
        // Two reasons, one agent.
        Assert.Equal(1, monitor.Waiting);
        // The stand's stream ends at once, and then what is known stays.
        Assert.Equal(new Monitor.State.Offline("The server ended the connection."), monitor.Current);
        var changes = scene.Changes;
        await scene.Settle();
        Assert.Equal(changes, scene.Changes);
        monitor.Stop();
    });

    [Fact]
    public Task AListThatFailsChangesNothing() => OneThread.Run(async () =>
    {
        var scene = new Scene { Sessions = "<html>", Agents = "[{}]" };
        await scene.Connect();
        Assert.Empty(scene.Monitor.Agents);
        Assert.Empty(scene.Monitor.Recent);
        scene.Monitor.Stop();
    });

    [Fact]
    public Task InboxNews() => OneThread.Run(async () =>
    {
        const string old = """{"key":"a","title":"Old","text":"t","firstSeen":1}""";
        var scene = new Scene { Inbox = $$"""{"entries":[{{old}}]}""" };
        var news = new List<string>();
        scene.Monitor.OnInboxNews = entry => news.Add(entry.Title);
        await scene.Connect();
        Assert.Empty(news);
        // The stand's stream ends at once, so the lists are read again soon.
        scene.Inbox = $$"""{"entries":[{{old}},{"key":"b","title":"New","text":"t","firstSeen":2},{"key":"c","title":"Read","text":"t","firstSeen":2,"readAt":3}]}""";
        Assert.True(await Wait.Until(() => news.Count > 0));
        await Task.Delay(1500);
        Assert.Equal(["New"], news);
        scene.Monitor.Stop();
    });

    // Notices

    private static readonly ActivityEvent turn = new ActivityEvent.Turn(plan, "2026-12-25T10:00:00Z");

    private static Task WithUnread(Func<Scene, Task> test, string? history = null, string more = "") => OneThread.Run(async () =>
    {
        // The list says it is unread; the events come from the test.
        var scene = new Scene { Sessions = """{"sessions":[{"agent":"ada","sessionId":"20260923-130655_plan","unreadAt":"2026-12-25T10:00:00Z"}]}""", Events = more };
        if (history is not null) scene.History = history;
        await scene.Connect();
        scene.Monitor.Stop();
        scene.Notices.Log.Clear();
        scene.Notices.Posted.Clear();
        await test(scene);
    });

    [Fact]
    public Task OneNoticeForATurn() => WithUnread(async scene =>
    {
        scene.Announcer.Handle(turn);
        scene.Announcer.Handle(turn);
        await scene.Settle();
        var notice = Assert.Single(scene.Notices.Posted);
        Assert.Equal(("reply", "ada · plan", "Done.", false), (notice.Kind, notice.Title, notice.Text, notice.HasSound));
        Assert.Contains(scene.Stand.Asked, a => a.StartsWith("GET /chat/history", StringComparison.Ordinal));
        Assert.DoesNotContain(scene.Stand.Asked, a => a.Contains("/seen", StringComparison.Ordinal));
    });

    [Fact]
    public Task NotForTheChatInFront() => WithUnread(async scene =>
    {
        scene.Front.Add(plan);
        scene.Announcer.Handle(turn);
        scene.Announcer.Handle(new ActivityEvent.QuestionOpen(plan, "q", "Which?"));
        await scene.Settle();
        Assert.Empty(scene.Notices.Posted);
        Assert.Contains("POST /sessions/ada/20260923-130655_plan/seen Bearer x {}", scene.Stand.Asked);
    });

    [Fact]
    public Task NotBetweenAgents() => WithUnread(async scene =>
    {
        scene.Announcer.Handle(turn);
        await scene.Settle();
        Assert.Empty(scene.Notices.Posted);
    }, """{"events":[{"kind":"user_message","text":"hi","from_agent":"bob"},{"kind":"assistant_message","text":"Done."}]}""");

    [Fact]
    public Task NotWhenSeenMeanwhile() => WithUnread(async scene =>
    {
        scene.Announcer.Handle(turn);
        scene.Announcer.Handle(new ActivityEvent.Seen(plan, "2026-12-25T10:00:01Z"));
        await scene.Settle();
        Assert.Equal(["clear reply ada/20260923-130655_plan"], scene.Notices.Log);
        // Nor for another server.
        scene.Announcer.Handle(turn);
        scene.Announcer.Stop();
        await scene.Settle();
        Assert.Empty(scene.Notices.Posted);
        // Nor when it is not unread.
        scene.Announcer.Handle(new ActivityEvent.Turn(new("bob", "main"), "2026-12-25T10:00:00Z"));
        await scene.Settle();
        Assert.Empty(scene.Notices.Posted);
    });

    [Fact]
    public Task AQuestionHasItsOwn() => WithUnread(async scene =>
    {
        scene.Announcer.Handle(turn);
        await scene.Settle();
        Assert.Empty(scene.Notices.Posted);
        scene.Announcer.Handle(new ActivityEvent.QuestionOpen(plan, "q", "**Which** one?"));
        scene.Announcer.Handle(new ActivityEvent.QuestionClosed(plan, "q"));
        var notice = Assert.Single(scene.Notices.Posted);
        Assert.Equal(("ada · plan asks", "Which one?", true), (notice.Title, notice.Text, notice.HasSound));
        Assert.Equal("clear question ada/20260923-130655_plan", scene.Notices.Log[^1]);
    }, more: Scene.Event("question", plan, ""","phase":"open","questionId":"q","question":"Which?" """));

    [Fact]
    public void WhatANoticeHolds()
    {
        Assert.Equal("ada", Notice.Reply(new("ada", "main"), "x").Title);
        var card = Notice.Inbox(new("k", "T", "t", 1, Url: "somora:card/my%20p/7"));
        Assert.Equal("my p", card.Info["project"]);
        Assert.Equal("https://a.example", Notice.Inbox(new("k", "T", "t", 1, Url: "https://a.example")).Info["url"]);
        Assert.Empty(Notice.Inbox(new("k", "T", "t", 1, Url: "http://a.example")).Info);
        Assert.Empty(Notice.Inbox(new("k", "T", "t", 1, Url: "https://a.example/" + new string('x', 2000))).Info);
        // What XML cannot hold, half a sign, and more than Windows takes.
        Assert.Equal("a[b\nc\uFFFD", Notice.Inbox(new("k", "T", "a\u001b[b\nc\uD83E", 1)).Text);
        var cut = Notice.Inbox(new("k", "T", string.Concat(Enumerable.Repeat("🦊", 900)), 1)).Text;
        Assert.EndsWith("🦊…", cut);
        Assert.Equal(1201, cut.Length);
        Assert.Equal(card.Tag, Notice.TagOf("k"));
        Assert.True(Notice.TagOf(new string('x', 500)).Length <= 64);
        Assert.NotEqual(Notice.TagOf("a"), Notice.TagOf("b"));
    }

    [Fact]
    public void WhereANoticeLeads()
    {
        NoticeTarget To(params (string, string)[] info) => NoticeTarget.From(info.Append(("server", server.OriginalString)).ToDictionary(i => i.Item1, i => i.Item2), server);
        Assert.Equal(new NoticeTarget.Chat(plan), To(("agent", plan.Agent), ("session", plan.Session)));
        Assert.Equal(new NoticeTarget.Card("p", "7"), To(("project", "p"), ("card", "7")));
        Assert.Equal(new NoticeTarget.Link(new("https://a.example/x")), To(("url", "https://a.example/x")));
        Assert.Equal(new NoticeTarget.Desktop(), To(("url", "file:///c:/x.exe")));
        Assert.Equal(new NoticeTarget.Desktop(), To());
        var chat = new Dictionary<string, string> { ["agent"] = "ada", ["session"] = "main", ["server"] = "https://other.example" };
        Assert.Equal(new NoticeTarget.Desktop(), NoticeTarget.From(chat, server));
        Assert.Equal(new NoticeTarget.Desktop(), NoticeTarget.From(chat, null));
    }

    // The tray

    private static string Written(IReadOnlyList<TrayEntry> entries, string before = "") => string.Join('\n', entries.Select(e =>
        before + (e == TrayEntry.Line ? "-" : $"{(e.Action is null && e.Entries is null ? "(" + e.Text + ")" : e.Text)}{(e.Badge is null ? "" : $" [{e.Badge}]")}{(e.Entries is null ? "" : "\n" + Written(e.Entries, before + "  "))}")));

    [Fact]
    public void MenuWithoutAServer()
    {
        Assert.Equal((TrayLook.Offline, "somora, not connected"), TrayMenu.Symbol(null));
        Assert.Equal($"(Not set up)\n-\nOpen at Login\nOpen somora\nConnect to Server…\n-\n(somora {AppVersion.Text})\n(Check for Updates…)\n(Check for Updates Automatically)\n-\nQuit somora", Written(new TrayMenu().Entries(null, [])));
        using var client = new ServerClient(server, null);
        Assert.StartsWith("(Connecting to somora.example…)\n-\nOpen", Written(new TrayMenu().Entries(new Monitor(client), [])));
    }

    [Fact]
    public Task MenuWhileConnected() => OneThread.Run(async () =>
    {
        var scene = new Scene
        {
            Events = Scene.Event("streaming", new("ada", "main"), ""","phase":"start" """),
            Sessions = """
                {"sessions":[
                {"agent":"ada","sessionId":"20260923-130655_plan","slug":"plan","lastActivity":"2","unreadAt":"2026-12-25T09:00:00Z"},
                {"agent":"ada","sessionId":"b","slug":"b","lastActivity":"4"}]}
                """,
        };
        var chosen = new List<string>();
        var menu = new TrayMenu { OnSession = about => chosen.Add($"{about.Agent}/{about.Session}"), OnQuit = () => chosen.Add("quit") };
        string? written = null;
        (TrayLook, string) symbol = default;
        IReadOnlyList<TrayEntry> entries = [];
        // The stand's stream ends at once: look while it is there.
        scene.Monitor.OnEvent = happened =>
        {
            if (happened is not ActivityEvent.Streaming || scene.Monitor.Agents.Count == 0) return;
            entries = menu.Entries(scene.Monitor, [new SingleView.Chat("ada", "20260923-130655_plan")]);
            written = Written(entries);
            symbol = TrayMenu.Symbol(scene.Monitor);
        };
        scene.Monitor.Connect();
        Assert.True(await Wait.Until(() => written is not null));
        scene.Monitor.Stop();
        Assert.Equal((TrayLook.Waiting, "1 agent has something unread or a question"), symbol);
        Assert.Equal($"""
            (Connected to somora.example)
            -
            (1 with something unread or a question)
            🦊 ada [working · unread]
              Open plan
              Open main
              -
              (Recent sessions)
              b
            bob
              Open main
            -
            ada · plan [unread]
            -
            Open at Login
            Open somora
            Connect to Server…
            -
            (somora {AppVersion.Text})
            (Check for Updates…)
            (Check for Updates Automatically)
            -
            Quit somora
            """, written, ignoreLineEndingDifferences: true);
        entries[3].Entries![0].Action!();
        entries[^1].Action!();
        Assert.Equal(["ada/20260923-130655_plan", "quit"], chosen);
        Assert.StartsWith("(somora.example does not answer)\n-\nOpen at Login", Written(menu.Entries(scene.Monitor, [])));
    });

    [Fact]
    public async Task AsksTheServer()
    {
        var stand = new Stand(path => path switch
        {
            "/chat/history" => (200, """{"events":[]}"""),
            "/agents/a%20b/sessions" => (409, """{"error":"exists","id":"20260923-130655_plan"}"""),
            _ => (400, """{"error":"no such thing"}"""),
        });
        using var client = new ServerClient(server, "x", stand);
        Assert.Equal("20260923-130655_plan", await client.CreateSession("a b", "plan"));
        Assert.Empty(await client.History(new("a+b", "main"), 5));
        Assert.Equal("no such thing", (await Assert.ThrowsAsync<ServerClient.Status>(() => client.CreateSession("bob", "x y"))).Message);
        Assert.Equal("""POST /agents/a%20b/sessions Bearer x {"slug":"plan"}""", stand.Asked.First());
    }
}
