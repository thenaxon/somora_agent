using System.Text.Json;
using Somora.App;

namespace Somora.Core.Tests;

/// <summary>Which windows are open, what they and the desktop are told, and what comes back.</summary>
public class OwnWindows
{
    private static readonly Uri server = new("http://somora.example:18737");
    private static readonly LoginCookie cookie = new("a", "b", "/", false, true, null);

    private sealed class FakeWindow(WindowCoordinator owner, WindowRequest request, Desk desk) : IWebWindow
    {
        public WindowRequest Request { get; } = request;
        public WindowContent Content { get; private set; } = request.Content;
        public bool IsLoaded { get; private set; }
        public bool KeepsOnTop { get; set; }
        public WindowFrame Frame { get; set; } = new(10, 20, 520, 640);
        public bool IsInFront => desk.Front == this;
        public bool IsClosed { get; private set; }
        public int Loads { get; private set; }
        public string? Problem { get; private set; }
        public string? Client { get; set; }
        public TypedDraft Draft { get; set; }
        /// <summary>Set, the page takes its time to say what is typed.</summary>
        public TaskCompletionSource? Thinking { get; set; }
        public List<string> Told { get; } = [];
        public List<string> Applied { get; } = [];
        public List<string> Person { get; } = [];
        public string[] Front { get; set; } = [];

        public Task Load(LoginCookie? cookie) { Loads++; IsLoaded = true; Problem = null; return Task.CompletedTask; }
        public void ShowOffline(string? problem) { Problem = problem; IsLoaded = false; }
        public void Tell(string json) => Told.Add(json);
        public void Apply(string key, string? value) => Applied.Add($"{key}={value ?? "-"}");
        public async Task<TypedDraft> Typed() { if (Thinking is not null) await Thinking.Task; return Draft; }
        public Task TellPerson(string text) { Person.Add(text); return Task.CompletedTask; }
        public Task<bool> Shows(SessionRef about) => Task.FromResult(Content is WindowContent.Single(SingleView.Chat chat) ? chat.IsSame(new SingleView.Chat(about.Agent, about.Session)) : Front.Contains(about.Session));
        public void MoveTo(SingleView view) => Content = new WindowContent.Single(view);
        public void Place(WindowFrame frame) => Frame = frame;
        public void BringForward() => desk.Front = this;
        public void Close()
        {
            if (IsClosed) return;
            IsClosed = true;
            if (desk.Front == this) desk.Front = null;
            owner.Closed(this);
        }
    }

    private sealed class Desk : IDisposable
    {
        private readonly TestFolder folder = new();
        public Preferences Preferences { get; }
        public List<FakeWindow> Made { get; } = [];
        public IWebWindow? Front { get; set; }
        public WindowCoordinator Windows { get; private set; }

        public Desk()
        {
            Preferences = new(folder["preferences.json"]);
            Windows = Again();
        }

        /// <summary>As after a new start: only what is stored is left.</summary>
        public WindowCoordinator Again(Uri? other = null)
        {
            Made.Clear();
            return Windows = new(other ?? server, new Preferences(folder["preferences.json"]), (owner, request) =>
            {
                var window = new FakeWindow(owner, request, this);
                Made.Add(window);
                return window;
            });
        }

        public FakeWindow Desktop => (FakeWindow)Windows.Desktop!;
        public FakeWindow Other(int at = 0) => (FakeWindow)Windows.Others[at];
        public bool Ask(IWebWindow from, string json)
        {
            using var body = JsonDocument.Parse(json);
            return Does(from, PageMessage.Parse(body.RootElement)!);
        }
        public bool Does(IWebWindow from, PageMessage message) => Windows.Asks(from, message).GetAwaiter().GetResult();
        public Desk Ready()
        {
            Windows.Start();
            Assert.True(Ask(Desktop, """{"type":"desktopReady"}"""));
            return this;
        }
        public FakeWindow Detach(string agent, string session, string? draft = null)
        {
            Assert.True(Does(Desktop, new PageMessage.OpenWindow(new SingleView.Chat(agent, session), "a title", null, null, draft)));
            return Other(Windows.Others.Count - 1);
        }
        public void Dispose() => folder.Dispose();
    }

    private static string Chats(params string[] chats) => Windows(chats, []);

    private static string Windows(string[] chats, string[] panels) =>
        $$"""{"type":"windows","chats":[{{string.Join(',', chats.Select(c => $$"""{"agent":"{{c.Split('/')[0]}}","session":"{{c.Split('/')[1]}}"}"""))}}],"panels":[{{string.Join(',', panels.Select(p => $"\"{p}\""))}}]}""";

    [Fact]
    public void AChatIsOpenOnce()
    {
        using var desk = new Desk().Ready();
        Assert.Equal([Chats()], desk.Desktop.Told);

        Assert.True(desk.Ask(desk.Desktop, """{"type":"openWindow","view":{"view":"chat","agent":"ada","session":"20260923-130655_plan"},"title":"ada · plan","width":9000,"height":10,"draft":"{}"}"""));
        var plan = desk.Other();
        Assert.Equal(("ada · plan", 2400.0, 280.0, "{}"), (plan.Request.Title, plan.Request.Width, plan.Request.Height, plan.Request.Draft));
        Assert.Same(desk.Desktop, plan.Request.Near);
        Assert.Same(plan, desk.Front);
        Assert.Equal(Chats("ada/20260923-130655_plan"), desk.Desktop.Told[^1]);

        // Under its other name it is the same one.
        desk.Windows.ShowDesktop();
        Assert.Same(plan, desk.Detach("ada", "plan"));
        Assert.Same(plan, desk.Front);
        desk.Windows.ShowDesktop();
        desk.Windows.OpenChat(new("ada", "plan"));
        Assert.Same(plan, desk.Front);
        desk.Windows.OpenChatInOwnWindow(new("ada", "plan"));
        Assert.Single(desk.Windows.Others);

        // One without a window opens on the desktop.
        Assert.True(desk.Ask(plan, """{"type":"openChat","agent":"bob","session":"main"}"""));
        Assert.Same(desk.Desktop, desk.Front);
        Assert.Equal("""{"type":"openChat","agent":"bob","session":"main"}""", desk.Desktop.Told[^1]);

        var file = """{"type":"openWindow","view":{"view":"file","path":"/a/b.md"},"title":"b.md","width":760,"height":760}""";
        Assert.True(desk.Ask(plan, file));
        Assert.True(desk.Ask(plan, file));
        Assert.Equal(2, desk.Windows.Others.Count);
        // Files are not in the desktop's list.
        Assert.Equal(Chats("ada/20260923-130655_plan"), desk.Desktop.Told[^1]);
    }

    [Fact]
    public void TheDesktopHearsWhenItListens()
    {
        using var desk = new Desk();
        desk.Windows.Start();
        desk.Windows.OpenCard("p", "7");
        desk.Windows.OpenChat(new("ada", "main"), "typed");
        Assert.Empty(desk.Desktop.Told);
        // Only the desktop can say so.
        Assert.False(desk.Does(new FakeWindow(desk.Windows, new(new WindowContent.Desktop(), ""), desk), new PageMessage.DesktopReady()));
        Assert.True(desk.Does(desk.Desktop, new PageMessage.DesktopReady()));
        string[] first = [Chats(), """{"type":"openCard","project":"p","id":"7"}""", """{"type":"openChat","agent":"ada","session":"main","draft":"typed"}"""];
        Assert.Equal(first, desk.Desktop.Told);
        Assert.True(desk.Does(desk.Desktop, new PageMessage.DesktopReady()));
        Assert.Equal([.. first, Chats()], desk.Desktop.Told);

        // Closed, it comes back for what it is asked.
        var before = desk.Desktop;
        before.Close();
        Assert.Null(desk.Windows.Desktop);
        Assert.True(desk.Does(before, new PageMessage.OpenBrowser("x", "y")));
        Assert.NotSame(before, desk.Desktop);
        Assert.Empty(desk.Desktop.Told);
        desk.Does(desk.Desktop, new PageMessage.DesktopReady());
        Assert.Equal("""{"type":"openBrowser","id":"x","title":"y"}""", desk.Desktop.Told[^1]);
        // Loaded anew, it has to say so again.
        desk.Windows.Retries(desk.Desktop);
        var count = desk.Desktop.Told.Count;
        desk.Windows.OpenCard("p", "8");
        Assert.Equal(count, desk.Desktop.Told.Count);
    }

    [Fact]
    public void MovesToAnotherSession()
    {
        using var desk = new Desk().Ready();
        var plan = desk.Detach("ada", "plan");
        var main = desk.Detach("ada", "main");
        Assert.False(desk.Ask(main, """{"type":"sessionChanged","agent":"ada","session":"plan"}"""));
        Assert.Same(plan, desk.Front);
        Assert.Equal(new WindowContent.Single(new SingleView.Chat("ada", "main")), main.Content);
        Assert.True(desk.Ask(main, """{"type":"sessionChanged","agent":"ada","session":"other"}"""));
        Assert.Equal(Chats("ada/plan", "ada/other"), desk.Desktop.Told[^1]);
        Assert.True(desk.Ask(plan, """{"type":"sessionChanged","agent":"ada","session":"plan"}"""));
        Assert.Equal(["plan", "other"], desk.Windows.Chats.Select(c => c.Session));
    }

    [Fact]
    public async Task GoesBackWithItsDraft()
    {
        using var desk = new Desk().Ready();
        var plan = desk.Detach("ada", "plan");
        plan.Draft = new("""{"text":"a \"b\""}""", true);
        await desk.Windows.GoesBack(plan);
        await desk.Windows.GoesBack(plan);
        Assert.False(plan.IsClosed);
        Assert.Equal(2, plan.Person.Count);
        Assert.Equal("A file is still being uploaded. Try again when it is done.", plan.Person[0]);

        plan.Draft = plan.Draft with { IsUploading = false };
        await desk.Windows.GoesBack(plan);
        Assert.True(plan.IsClosed);
        // First it is no longer out, then it opens: else the page would call the window.
        Assert.Equal(Chats(), desk.Desktop.Told[^2]);
        using var told = JsonDocument.Parse(desk.Desktop.Told[^1]);
        Assert.Equal("""{"text":"a \"b\""}""", told.RootElement.GetProperty("draft").GetString());
        Assert.Same(desk.Desktop, desk.Front);

        var empty = desk.Detach("ada", "plan");
        await desk.Windows.GoesBack(empty);
        Assert.Equal("""{"type":"openChat","agent":"ada","session":"plan"}""", desk.Desktop.Told[^1]);
    }

    /// <summary>Sessions, Media and Projects go out of the desktop and back as chats do, with
    /// what they show; one that cannot go now says why and stays.</summary>
    [Fact]
    public async Task APanelGoesBackWithWhatItShows()
    {
        using var desk = new Desk().Ready();
        Assert.True(desk.Ask(desk.Desktop, """{"type":"openWindow","view":{"view":"panel","panel":"media"},"title":"Media","draft":"{\"tab\":\"video\"}"}"""));
        var media = desk.Other();
        Assert.Equal(("Media", "{\"tab\":\"video\"}"), (media.Request.Title, media.Request.Draft));
        Assert.Equal(Windows([], ["media"]), desk.Desktop.Told[^1]);
        // Open once: the tile brings it forward.
        Assert.True(desk.Ask(desk.Desktop, """{"type":"openWindow","view":{"view":"panel","panel":"media"},"title":"Media"}"""));
        Assert.Single(desk.Windows.Others);

        media.Draft = new("""{"tab":"image"}""", false, "Media is making something; it stays until that is done.");
        await desk.Windows.GoesBack(media);
        Assert.False(media.IsClosed);
        Assert.Equal(["Media is making something; it stays until that is done."], media.Person);

        media.Draft = new("""{"tab":"image"}""", false);
        await desk.Windows.GoesBack(media);
        Assert.True(media.IsClosed);
        Assert.Equal("""{"type":"openPanel","panel":"media","draft":"{\u0022tab\u0022:\u0022image\u0022}"}""", desk.Desktop.Told[^1]);
        Assert.Same(desk.Desktop, desk.Front);
        Assert.Equal(Windows([], []), desk.Desktop.Told[^2]);
    }

    [Fact]
    public async Task ClosedByThePerson()
    {
        using var desk = new Desk().Ready();
        // Nothing typed: it only closes.
        await desk.Windows.ClosesByPerson(desk.Detach("ada", "plan"));
        Assert.Empty(desk.Windows.Others);
        Assert.Equal(Chats(), desk.Desktop.Told[^1]);

        var typed = desk.Detach("ada", "plan");
        typed.Draft = new("typed", false);
        await desk.Windows.ClosesByPerson(typed);
        Assert.Contains("\"draft\":\"typed\"", desk.Desktop.Told[^1]);
        // Closing a window brings no other one forward.
        Assert.Null(desk.Front);

        // While a file is on its way it asks once.
        var uploading = desk.Detach("ada", "plan");
        uploading.Draft = new(null, true);
        await desk.Windows.ClosesByPerson(uploading);
        Assert.False(uploading.IsClosed);
        Assert.Single(uploading.Person);
        await desk.Windows.ClosesByPerson(uploading);
        Assert.True(uploading.IsClosed);

        desk.Does(desk.Desktop, new PageMessage.OpenWindow(new SingleView.File("/a"), "a", null, null, null));
        await desk.Windows.ClosesByPerson(desk.Other());
        Assert.Empty(desk.Windows.Others);
    }

    [Fact]
    public async Task ThePageTakesItsTime()
    {
        using var desk = new Desk().Ready();
        var plan = desk.Detach("ada", "plan");
        plan.Draft = new("typed", false);
        plan.Thinking = new();
        var one = desk.Windows.ClosesByPerson(plan);
        var two = desk.Windows.ClosesByPerson(plan);
        Assert.True(two.IsCompleted);
        plan.Thinking.SetResult();
        await one;
        Assert.Single(desk.Desktop.Told, t => t.Contains("openChat", StringComparison.Ordinal));

        // Another server meanwhile: nothing opens on the old one.
        var late = desk.Detach("ada", "plan");
        late.Draft = new("typed", false);
        late.Thinking = new();
        var waits = desk.Windows.GoesBack(late);
        var made = desk.Made.Count;
        desk.Windows.CloseAll();
        late.Thinking.SetResult();
        await waits;
        desk.Windows.OpenChat(new("ada", "main"));
        Assert.Equal(made, desk.Made.Count);
        Assert.Null(desk.Windows.Desktop);
    }

    [Fact]
    public async Task ComeBackAfterARestart()
    {
        using var desk = new Desk().Ready();
        desk.Detach("ada", "20260923-130655_plan").KeepsOnTop = true;
        desk.Other().Frame = new(100, 200, 700, 500);
        desk.Does(desk.Desktop, new PageMessage.OpenWindow(new SingleView.File("/x/ü.md"), "t", null, null, null));
        desk.Windows.Opens(new Uri("http://somora.example:18737/files/a%20b.png"));
        desk.Windows.Save();
        desk.Windows.CloseAll();
        Assert.All(desk.Made, w => Assert.True(w.IsClosed));

        // Another server has a list of its own.
        desk.Again(new Uri("https://other.example")).Start();
        Assert.Empty(desk.Windows.Others);
        desk.Windows.Save();

        desk.Again().Start();
        // Not the picture: it is no view.
        Assert.Equal(["ada · plan", "ü.md"], desk.Windows.Others.Select(w => ((FakeWindow)w).Request.Title));
        Assert.True(desk.Other().KeepsOnTop);
        Assert.Equal(new WindowFrame(100, 200, 700, 500), desk.Other().Frame);
        Assert.False(desk.Other(1).KeepsOnTop);
        Assert.Same(desk.Desktop, desk.Front);

        // A closed one is forgotten a moment later, without anybody saving.
        desk.Other().Close();
        await Task.Delay(1000);
        desk.Again().Start();
        Assert.Equal(["ü.md"], desk.Windows.Others.Select(w => ((FakeWindow)w).Request.Title));
    }

    [Fact]
    public void PagesInWindows()
    {
        using var desk = new Desk().Ready();
        desk.Windows.Opens(new Uri("http://somora.example:18737/files/a%20b.png?x=1"));
        Assert.Equal(("a b.png", 900.0, 700.0), (desk.Other().Request.Title, desk.Other().Request.Width, desk.Other().Request.Height));
        Assert.IsType<WindowContent.Page>(desk.Other().Content);
        desk.Windows.Opens(new Uri("http://somora.example:18737/web/?view=chat&agent=ada"));
        desk.Windows.Opens(new Uri("http://somora.example:18737/web/?view=chat&agent=ada&session=main"));
        Assert.Equal(2, desk.Windows.Others.Count);
        Assert.Equal(new WindowContent.Single(new SingleView.Chat("ada", "main")), desk.Other(1).Content);
        // The same fields elsewhere are no view.
        desk.Windows.Opens(new Uri("http://somora.example:18737/other?view=chat&agent=ada"));
        Assert.IsType<WindowContent.Page>(desk.Other(2).Content);
    }

    [Fact]
    public void SharedSettings()
    {
        using var desk = new Desk().Ready();
        var plan = desk.Detach("ada", "plan");
        Assert.True(desk.Ask(desk.Desktop, """{"type":"preference","key":"somora.web.theme","value":"light"}"""));
        Assert.Equal(["somora.web.theme=light"], plan.Applied);
        Assert.Empty(desk.Desktop.Applied);
        Assert.True(desk.Ask(plan, """{"type":"preference","key":"somora-chat-zoom","value":"1.2"}"""));
        Assert.Equal(["somora-chat-zoom=1.2"], desk.Desktop.Applied);
        Assert.True(desk.Ask(desk.Desktop, """{"type":"preference","key":"somora.web.theme"}"""));
        Assert.Equal("somora.web.theme=-", plan.Applied[^1]);
    }

    [Fact]
    public void TerminalsOutside()
    {
        using var desk = new Desk().Ready();
        const string build = """{"type":"openTerminal","tmux":"build","target":"box"}""";
        // Nobody opens them: the page shows them itself.
        Assert.False(desk.Ask(desk.Desktop, build));
        var asked = new List<(string?, string?)>();
        desk.Windows.OpenTerminal = (tmux, target) =>
        {
            asked.Add((tmux, target));
            return Task.FromResult(asked.Count < 3);
        };
        Assert.True(desk.Ask(desk.Desktop, build));
        Assert.True(desk.Ask(desk.Desktop, """{"type":"openTerminal"}"""));
        Assert.False(desk.Ask(desk.Desktop, """{"type":"openTerminal","target":"box"}"""));
        Assert.Equal([("build", "box"), (null, null), (null, "box")], asked);
        desk.Windows.CloseAll();
        Assert.False(desk.Ask(desk.Desktop ?? desk.Made[0], build));
        Assert.Equal(3, asked.Count);
    }

    /// <summary>"Close all windows" of the taskbar: the desktop stays closed, whichever window
    /// goes first, and what was typed is there when the person opens it again.</summary>
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AllClosedByThePerson(bool isDesktopFirst)
    {
        using var desk = new Desk().Ready();
        var plan = desk.Detach("ada", "plan");
        var main = desk.Detach("ada", "main");
        plan.Draft = new("typed", false);
        plan.Thinking = new();
        var made = desk.Made.Count;
        var before = desk.Desktop;
        var one = desk.Windows.ClosesByPerson(plan);
        if (isDesktopFirst) before.Close();
        plan.Thinking.SetResult();
        await one;
        await desk.Windows.ClosesByPerson(main);
        if (!isDesktopFirst) before.Close();

        Assert.Null(desk.Windows.Desktop);
        Assert.Empty(desk.Windows.Others);
        Assert.Equal(made, desk.Made.Count);

        desk.Windows.ShowDesktop();
        Assert.True(desk.Does(desk.Desktop, new PageMessage.DesktopReady()));
        Assert.Equal([Chats(), """{"type":"openChat","agent":"ada","session":"plan","draft":"typed"}"""], desk.Desktop.Told);
        // Once.
        desk.Desktop.Close();
        desk.Windows.ShowDesktop();
        Assert.True(desk.Does(desk.Desktop, new PageMessage.DesktopReady()));
        Assert.Equal([Chats()], desk.Desktop.Told);
    }

    [Fact]
    public async Task SignInAndOut()
    {
        using var desk = new Desk();
        var retried = 0;
        desk.Windows.OnRetry = () => retried++;
        desk.Windows.Start();
        desk.Windows.IsOffline("gone");
        Assert.Equal("gone", desk.Desktop.Problem);
        Assert.Equal("gone", desk.Detach("ada", "plan").Problem);
        desk.Windows.Retries(desk.Desktop);
        Assert.Equal(1, retried);
        await desk.Windows.SignedIn(cookie);
        await desk.Windows.SignedIn(cookie);
        Assert.All(desk.Made, w => Assert.Equal(1, w.Loads));
        Assert.Equal(1, desk.Detach("bob", "main").Loads);
        // What was loaded stays.
        desk.Windows.IsOffline("gone again");
        Assert.All(desk.Made, w => Assert.Null(w.Problem));
        // A new one tries by itself: the page says what is wrong if it still is.
        Assert.Equal(1, desk.Detach("bob", "x").Loads);
    }

    [Fact]
    public async Task LookedAt()
    {
        using var desk = new Desk().Ready();
        desk.Desktop.Front = ["main"];
        desk.Detach("ada", "20260923-130655_plan");
        Assert.True(await desk.Windows.IsInFront(new("ada", "plan")));
        Assert.False(await desk.Windows.IsInFront(new("ada", "main")));
        desk.Windows.ShowDesktop();
        Assert.True(await desk.Windows.IsInFront(new("ada", "main")));
        Assert.False(await desk.Windows.IsInFront(new("ada", "plan")));
        desk.Front = null;
        Assert.False(await desk.Windows.IsInFront(new("ada", "main")));
    }

    [Fact]
    public void Places()
    {
        var screen = new WindowFrame(0, 0, 1920, 1040);
        Assert.Equal(new WindowFrame(700, 200, 520, 640), WindowFrame.Beside(null, 520, 640, 40, screen));
        Assert.Equal(new WindowFrame(140, 90, 520, 640), WindowFrame.Beside(new(100, 50, 800, 600, IsMaximized: true), 520, 640, 40, screen));
        Assert.Equal(new WindowFrame(1400, 400, 520, 640), WindowFrame.Beside(new(1800, 900, 800, 600), 520, 640, 40, screen));
        Assert.Equal(new WindowFrame(0, 0, 1920, 1040), WindowFrame.Beside(new(100, 50, 800, 600), 5000, 5000, 40, screen));
    }

    [Fact]
    public void KeptApart()
    {
        using var folder = new TestFolder();
        var path = folder["preferences.json"];
        var preferences = new Preferences(path) { Server = server };
        preferences.SetWindows([new(new SingleView.Chat("ada", "main"), new(1, 2, 3, 4), true)], server);
        preferences.SetDisplay("somora.a", "1");
        preferences.SetDisplay("somora.b", "2");
        preferences.SetDisplay("somora.a", null);
        var again = new Preferences(path);
        Assert.Equal([new SavedWindow(new SingleView.Chat("ada", "main"), new(1, 2, 3, 4), true)], again.Windows(server));
        Assert.Equal([new("somora.b", "2")], again.Display);

        // A list of a later app that this one cannot read takes nothing with it.
        File.WriteAllText(path, """{"server":"https://a.example","windows":{"https://a.example":[{"view":{"view":"new"},"frame":{},"keepOnTop":true}],"https://b.example":5}}""");
        again = new Preferences(path);
        Assert.Equal("https://a.example", again.Server!.OriginalString);
        Assert.Empty(again.Windows(again.Server));
        Assert.Empty(again.Windows(new Uri("https://b.example")));
    }
}

public class TheBridge
{
    private static JsonElement Body(string json) => JsonDocument.Parse(json).RootElement;

    [Fact]
    public void Scripts()
    {
        var plain = Bridge.Script(null, null);
        Assert.Contains("features: Object.freeze(['windows', 'terminal', 'terminal-target', 'panels']), draft: undefined", plain);
        Assert.DoesNotContain("Storage.prototype", plain);
        var full = Bridge.Script(new Dictionary<string, string> { ["somora.a"] = "</script>'\"\u2028" }, "it's \"typed\"\n");
        Assert.Contains("""draft: "it\u0027s \u0022typed\u0022\n" """.TrimEnd(), full);
        Assert.Contains("""{"somora.a":"\u003C/script\u003E\u0027\u0022\u2028"}""", full);
        Assert.Contains("value: null", Bridge.Preference("somora.a", null));
        Assert.Equal("""window.dispatchEvent(new CustomEvent('somora:mac', { detail: {"type":"windows","chats":[],"panels":[]} }))""", Bridge.Event(PageEvent.Windows([])));
    }

    [Fact]
    public void Drafts()
    {
        Assert.Equal(new TypedDraft("x", true), Bridge.ReadDraft("""{"draft":"x","uploading":true}"""));
        Assert.Equal(new TypedDraft(null, false), Bridge.ReadDraft("""{"draft":null,"uploading":false}"""));
        foreach (var none in new[] { null, "null", "", "[]", "5" }) Assert.Equal(default, Bridge.ReadDraft(none));
        Assert.Equal(new TypedDraft("{}", false, "unsaved"), Bridge.ReadDraft("""{"draft":"{}","uploading":false,"blocked":"unsaved"}"""));
        Assert.Null(Bridge.ReadDraft("""{"draft":null,"blocked":""}""").Blocked);
        Assert.Equal(300, Bridge.ReadDraft($$"""{"blocked":"{{new string('x', 900)}}"}""").Blocked!.Length);
    }

    [Fact]
    public void Messages()
    {
        Assert.Equal((4, new PageMessage.DesktopReady()), Bridge.ReadMessage(Body("""{"id":4,"message":{"type":"desktopReady"}}"""))!.Value);
        // An unknown one still gets its answer.
        Assert.Equal((5, null), Bridge.ReadMessage(Body("""{"id":5,"message":{"type":"run"}}"""))!.Value);
        foreach (var none in new[] { "5", "{}", """{"id":"4","message":{}}""", """{"id":4}""" }) Assert.Null(Bridge.ReadMessage(Body(none)));
        Assert.Equal("""{"id":4,"done":true}""", Bridge.Answer(4, true));
    }

    [Fact]
    public void Looks()
    {
        Assert.Equal(((byte)7, (byte)9, (byte)13), Bridge.ReadLook(Body("""{"look":"rgb(7, 9, 13)"}""")));
        foreach (var none in new[] { """{"look":"rgb(700, 9, 13)"}""", """{"look":"red"}""", """{"id":1}""", "[]" }) Assert.Null(Bridge.ReadLook(Body(none)));
        Assert.False(Bridge.IsLight((7, 9, 13)));
        Assert.True(Bridge.IsLight((238, 241, 245)));
    }

    [Fact]
    public void InFront()
    {
        Assert.True(Bridge.IsFront("""["20260923-130655_plan"]""", "plan"));
        foreach (var none in new[] { null, "null", "[]", "[null]", "{}", """["main"]""" }) Assert.False(Bridge.IsFront(none, "plan"));
    }
}
