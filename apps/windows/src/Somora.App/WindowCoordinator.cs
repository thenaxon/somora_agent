using Somora.Core;

namespace Somora.App;

/// <summary>What a window shows.</summary>
internal abstract record WindowContent
{
    private WindowContent() { }

    public sealed record Desktop : WindowContent;
    public sealed record Single(SingleView View) : WindowContent;
    /// <summary>Another page of the server, such as a picture in full size.</summary>
    public sealed record Page(Uri Url) : WindowContent;
}

/// <summary>A window to be made. The size is in points, not in the screen's pixels.</summary>
/// <param name="Near">The window it goes beside.</param>
/// <param name="Draft">Typed before this window took over the chat.</param>
internal sealed record WindowRequest(WindowContent Content, string Title, double Width = 0, double Height = 0, IWebWindow? Near = null, string? Draft = null);

/// <summary>A window with a page of the web client, as the coordinator sees it.</summary>
internal interface IWebWindow
{
    WindowContent Content { get; }
    /// <summary>True once the page was asked for; false again when it failed.</summary>
    bool IsLoaded { get; }
    bool KeepsOnTop { get; set; }
    WindowFrame Frame { get; }
    /// <summary>This PC's pairing, for the page shown now and after a reload.</summary>
    string? Client { set; }
    /// <summary>Whether the person works in it right now.</summary>
    bool IsInFront { get; }

    Task Load(LoginCookie? cookie);
    void ShowOffline(string? problem);
    /// <param name="json">A <see cref="PageEvent"/>.</param>
    void Tell(string json);
    /// <summary>Another window stored a display setting.</summary>
    void Apply(string key, string? value);
    Task<TypedDraft> Typed();
    Task TellPerson(string text);
    /// <summary>Whether a chat shows in this window right now.</summary>
    Task<bool> Shows(SessionRef about);
    void MoveTo(SingleView view);
    /// <summary>Puts it where it was, if that is still on a screen.</summary>
    void Place(WindowFrame frame);
    void BringForward();
    /// <summary>Closes without asking, and tells the coordinator.</summary>
    void Close();
}

/// <summary>Owns the windows: the desktop, and the chats and files in windows of their
/// own. A chat is open once, here or on the desktop.</summary>
internal sealed class WindowCoordinator(Uri server, Preferences preferences, Func<WindowCoordinator, WindowRequest, IWebWindow> make)
{
    private const string StillUploading = "A file is still being uploaded. Try again when it is done.";

    public Uri Server { get; } = server;
    /// <summary>Opens a terminal: a tmux session or a shell, and on which resource. False:
    /// the page should show one itself.</summary>
    public Func<string?, string?, Task<bool>> OpenTerminal { get; set; } = (_, _) => Task.FromResult(false);
    public Action OnRetry { get; set; } = () => { };

    private string? client;
    /// <summary>This PC's pairing on the server, for the pages.</summary>
    public string? Client
    {
        get => client;
        set
        {
            if (value == client) return;
            client = value;
            foreach (var window in All) window.Client = value;
        }
    }

    public IWebWindow? Desktop { get; private set; }
    public IReadOnlyList<IWebWindow> Others => others;
    private readonly List<IWebWindow> others = [];
    /// <summary>Asked to close or to go back, while the page says what is typed.</summary>
    private readonly HashSet<IWebWindow> leaving = [];
    /// <summary>Those whose person knows that a file is still being uploaded.</summary>
    private readonly HashSet<IWebWindow> warned = [];
    private readonly List<string> waiting = [];
    /// <summary>What the desktop got from windows that were closed, and when.</summary>
    private readonly List<(string Json, long At)> handed = [];
    /// <summary>"Close all windows" of the taskbar: one goes after the other.</summary>
    private const int TogetherMilliseconds = 5000;
    private LoginCookie? cookie;
    private bool isSignedIn;
    private string? problem;
    private bool desktopListens;
    private bool isClosing;
    private CancellationTokenSource? saving;

    private List<IWebWindow> All => Desktop is null ? [.. others] : [Desktop, .. others];
    private static SingleView? View(IWebWindow window) => (window.Content as WindowContent.Single)?.View;

    // Open and close

    public void Start()
    {
        ShowDesktop();
        foreach (var saved in preferences.Windows(Server))
        {
            var window = Open(new WindowContent.Single(saved.View), Title(saved.View), 520, 640);
            window.KeepsOnTop = saved.KeepOnTop;
            window.Place(saved.Frame);
        }
        Desktop?.BringForward();
    }

    public static string Title(SingleView view) => view switch
    {
        SingleView.Chat(var agent, var session) => $"{agent} · {Session.Name(session)}",
        SingleView.Panel(var name) => char.ToUpperInvariant(name[0]) + name[1..],
        SingleView.File(var path) => LastPart(path),
        _ => "somora",
    };

    private static string LastPart(string path) => path.TrimEnd('/').Split('/')[^1];

    public void ShowDesktop()
    {
        if (isClosing) return;
        if (Desktop is null)
        {
            desktopListens = false;
            Desktop = make(this, new(new WindowContent.Desktop(), "somora"));
            Prepare(Desktop);
        }
        Desktop.BringForward();
    }

    private IWebWindow Open(WindowContent content, string title, double width, double height, string? draft = null)
    {
        var near = All.FirstOrDefault(w => w.IsInFront) ?? others.LastOrDefault();
        var window = make(this, new(content, title, width, height, near, draft));
        others.Add(window);
        Prepare(window);
        window.BringForward();
        Changed();
        return window;
    }

    private void Prepare(IWebWindow window)
    {
        window.Client = client;
        if (isSignedIn) _ = window.Load(cookie);
        else if (problem is not null) window.ShowOffline(problem);
    }

    private IWebWindow? Find(SingleView view) => others.FirstOrDefault(w => View(w)?.IsSame(view) == true);

    private void OpenOrFind(SingleView view, string title, double width, double height, string? draft = null)
    {
        if (Find(view) is { } open) open.BringForward();
        else Open(new WindowContent.Single(view), title, width, height, draft);
    }

    /// <summary>Shows a chat where it is open, else on the desktop.</summary>
    public void OpenChat(SessionRef about, string? draft = null)
    {
        if (Find(new SingleView.Chat(about.Agent, about.Session)) is { } window) window.BringForward();
        else TellDesktop(PageEvent.OpenChat(about, draft));
    }

    public void OpenChatInOwnWindow(SessionRef about)
    {
        var view = new SingleView.Chat(about.Agent, about.Session);
        OpenOrFind(view, Title(view), 520, 640);
    }

    public void OpenCard(string project, string id) => TellDesktop(PageEvent.OpenCard(project, id));

    public void CloseAll()
    {
        // The list of open windows stays as it is.
        saving?.Cancel();
        isClosing = true;
        foreach (var window in All) window.Close();
    }

    // Connection

    public async Task SignedIn(LoginCookie? given)
    {
        cookie = given;
        isSignedIn = true;
        problem = null;
        foreach (var window in All)
        {
            if (!window.IsLoaded) await window.Load(given);
        }
    }

    /// <summary>The server does not answer. Pages that were loaded stay: they connect
    /// again by themselves.</summary>
    public void IsOffline(string text)
    {
        problem = text;
        foreach (var window in All.Where(w => !w.IsLoaded)) window.ShowOffline(text);
    }

    // The page shown in front

    /// <summary>Whether the person is looking at this chat.</summary>
    public async Task<bool> IsInFront(SessionRef about) => All.FirstOrDefault(w => w.IsInFront) is { } window && await window.Shows(about);

    /// <summary>The chats in windows of their own.</summary>
    public IEnumerable<SingleView.Chat> Chats => others.Select(View).OfType<SingleView.Chat>();

    /// <summary>The desktop's windows in windows of their own.</summary>
    public IEnumerable<SingleView.Panel> Panels => others.Select(View).OfType<SingleView.Panel>();

    // The desktop page

    private void TellDesktop(string json)
    {
        ShowDesktop();
        Hand(json);
    }

    /// <summary>For the desktop when it listens, however long that takes. Opens nothing.</summary>
    private void Hand(string json)
    {
        if (desktopListens) Desktop?.Tell(json);
        else waiting.Add(json);
    }

    private static bool IsRecent(long at) => Environment.TickCount64 - at < TogetherMilliseconds;

    /// <summary>A chat with something typed goes to the desktop without a word: closing a
    /// window must not open one. If the desktop is closed along with it, before or after,
    /// the text waits until it is opened again.</summary>
    private void HandSilently(string json)
    {
        if (isClosing) return;
        handed.RemoveAll(h => !IsRecent(h.At));
        if (desktopListens) handed.Add((json, Environment.TickCount64));
        Hand(json);
    }

    private void TellDesktopWindows()
    {
        if (desktopListens) Desktop?.Tell(PageEvent.Windows(Chats, Panels));
    }

    // What a window asks for

    /// <summary>A page asked for something. False: it did not happen, and the page should
    /// do it itself.</summary>
    public async Task<bool> Asks(IWebWindow window, PageMessage message)
    {
        if (isClosing) return false;
        switch (message)
        {
            case PageMessage.DesktopReady:
                if (window != Desktop) return false;
                desktopListens = true;
                TellDesktopWindows();
                foreach (var json in waiting) window.Tell(json);
                waiting.Clear();
                return true;

            case PageMessage.OpenWindow(var view, var title, var width, var height, var draft):
                OpenOrFind(view, title, Math.Clamp(width ?? 520, 360, 2400), Math.Clamp(height ?? 640, 280, 1600), draft);
                return true;

            case PageMessage.OpenChat(var agent, var session):
                OpenChat(new(agent, session));
                return true;

            case PageMessage.SessionChanged(var agent, var session):
                var chat = new SingleView.Chat(agent, session);
                if (Find(chat) is { } open && open != window)
                {
                    open.BringForward();
                    return false;
                }
                window.MoveTo(chat);
                Changed();
                return true;

            case PageMessage.OpenBrowser(var id, var title):
                TellDesktop(PageEvent.OpenBrowser(id, title));
                return true;

            case PageMessage.Preference(var key, var value):
                preferences.SetDisplay(key, value);
                foreach (var other in All.Where(w => w != window)) other.Apply(key, value);
                return true;

            case PageMessage.OpenTerminal(var tmux, var target):
                return await OpenTerminal(tmux, target);

            default: return false;
        }
    }

    /// <summary>A page of the same server wants a window beside this one.</summary>
    public void Opens(Uri url)
    {
        if (isClosing) return;
        if (url.AbsolutePath.StartsWith("/web", StringComparison.Ordinal) && SingleView.FromUrl(url) is { } view) OpenOrFind(view, Title(view), 760, 760);
        else Open(new WindowContent.Page(url), Uri.UnescapeDataString(LastPart(url.AbsolutePath)) is { Length: > 0 } name ? name : "somora", 900, 700);
    }

    public void Retries(IWebWindow window)
    {
        if (window == Desktop) desktopListens = false;
        if (isSignedIn && problem is null) _ = window.Load(cookie);
        else OnRetry();
    }

    /// <summary>The person wants this chat on the desktop again.</summary>
    public Task GoesBack(IWebWindow window) => Leaves(window, alwaysOpens: true);

    /// <summary>The person closes a window. What is typed in a chat is not lost: the
    /// desktop gets it, but does not open or come forward for it.</summary>
    public Task ClosesByPerson(IWebWindow window) => Leaves(window, alwaysOpens: false);

    private async Task Leaves(IWebWindow window, bool alwaysOpens)
    {
        if (alwaysOpens && View(window) is SingleView.Panel)
        {
            await PanelGoesBack(window);
            return;
        }
        if (View(window) is not SingleView.Chat)
        {
            if (!alwaysOpens) window.Close();
            return;
        }
        if (!leaving.Add(window)) return;
        TypedDraft typed;
        try { typed = await window.Typed(); }
        finally { leaving.Remove(window); }
        // Closed meanwhile, or moved to another session.
        if (!others.Contains(window) || View(window) is not SingleView.Chat chat) return;
        // Whoever closes it a second time means it.
        if (typed.IsUploading && (alwaysOpens || warned.Add(window)))
        {
            await window.TellPerson(StillUploading);
            return;
        }
        window.Close();
        var about = new SessionRef(chat.Agent, chat.Session);
        if (alwaysOpens) OpenChat(about, typed.Draft);
        else if (typed.Draft is not null) HandSilently(PageEvent.OpenChat(about, typed.Draft));
    }

    /// <summary>A desktop window back on the desktop: what it shows (selection, filters,
    /// search) goes along, as a chat's draft does. One with unsaved changes, or one that is
    /// making something, says why it stays.</summary>
    private async Task PanelGoesBack(IWebWindow window)
    {
        if (!leaving.Add(window)) return;
        TypedDraft shown;
        try { shown = await window.Typed(); }
        finally { leaving.Remove(window); }
        if (!others.Contains(window) || View(window) is not SingleView.Panel panel) return;
        if (shown.Blocked is { } blocked)
        {
            await window.TellPerson(blocked);
            return;
        }
        window.Close();
        TellDesktop(PageEvent.OpenPanel(panel.Name, shown.Draft));
    }

    public void Closed(IWebWindow window)
    {
        if (window == Desktop)
        {
            Desktop = null;
            desktopListens = false;
            waiting.AddRange(handed.Where(h => IsRecent(h.At)).Select(h => h.Json));
            handed.Clear();
        }
        else
        {
            others.Remove(window);
            warned.Remove(window);
        }
        Changed();
    }

    /// <summary>A window moved, or stays on top now. The desktop hears of its own windows
    /// after every change, and the list is stored a moment later.</summary>
    public void Changed()
    {
        if (isClosing) return;
        TellDesktopWindows();
        saving?.Cancel();
        saving = new CancellationTokenSource();
        _ = SaveSoon(saving.Token);
    }

    private async Task SaveSoon(CancellationToken cancel)
    {
        try { await Task.Delay(300, cancel); }
        catch (OperationCanceledException) { return; }
        if (!cancel.IsCancellationRequested) Save();
    }

    /// <summary>Writes the list of open windows now.</summary>
    public void Save()
    {
        if (isClosing) return;
        saving?.Cancel();
        preferences.SetWindows([.. others.Where(w => View(w) is not null).Select(w => new SavedWindow(View(w)!, w.Frame, w.KeepsOnTop))], Server);
    }
}
