using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using Microsoft.Windows.Storage.Pickers;
using Somora.Core;
using Windows.Graphics;
using Launcher = Windows.System.Launcher;

namespace Somora.App;

/// <summary>A window that shows a page of the web client.</summary>
internal sealed partial class WebWindow : Window, IWebWindow
{
    public static string IconPath { get; } = System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "somora.ico");

    private static Task<CoreWebView2Environment>? environment;
    /// <summary>The numbers of the stores in use (<see cref="Store"/>).</summary>
    private static readonly SortedSet<int> stores = [];

    public WindowContent Shown { get; private set; }
    WindowContent IWebWindow.Content => Shown;
    /// <summary>True once the page was asked for; false again when it failed.</summary>
    public bool IsLoaded { get; private set; }
    /// <summary>Where it is, or goes back to when it is no longer maximized.</summary>
    public WindowFrame Frame { get; private set; }

    private readonly Uri server;
    private readonly WindowCoordinator coordinator;
    private readonly Preferences preferences;
    private readonly nint handle;
    private readonly Grid page = new();
    /// <summary>Above the page: the desktop's menu, or the title of another window.</summary>
    private readonly Grid bar;
    private readonly ToggleButton? pin;
    private readonly AppWindowPresenter presenter;
    private readonly DispatcherQueueTimer saving;
    /// <summary>Only one dialog can be open in a window; the next one waits.</summary>
    private readonly SemaphoreSlim asking = new(1, 1);
    private readonly TaskCompletionSource closed = new();
    /// <summary>Over plain HTTP a store may hold only six connections, and a page keeps
    /// two to three. Windows with stores of their own do not starve each other. Null: the
    /// app's own store.</summary>
    private readonly int? store;
    private WebView2 webView = new();
    private UIElement? offline;
    /// <summary>The script that runs before each page, to replace it.</summary>
    private string? script;
    /// <summary>Typed before this window took over the chat; kept until a page has it.</summary>
    private string? draft;
    /// <summary>One replaces it at a time.</summary>
    private readonly SemaphoreSlim preparing = new(1);
    private bool isStarting;
    private bool isClosed;
    /// <summary>Closed by the app: nobody is asked anything more.</summary>
    private bool isLeaving;

    /// <summary>The agent whose chat this is, in a window of its own.</summary>
    public string? Agent => (View as SingleView.Chat)?.Agent;

    private SingleView? View => (Shown as WindowContent.Single)?.View;

    /// <param name="newSession">Asks for one, in this window.</param>
    /// <param name="hasAgents">Whether there is an agent to make one for.</param>
    public WebWindow(WindowRequest request, WindowCoordinator coordinator, Preferences preferences, Action<WebWindow> newSession, Func<bool> hasAgents)
    {
        Shown = request.Content;
        server = coordinator.Server;
        this.coordinator = coordinator;
        this.preferences = preferences;
        draft = request.Draft;
        handle = WinRT.Interop.WindowNative.GetWindowHandle(this);
        Title = request.Title;
        SystemBackdrop = new MicaBackdrop();
        presenter = AppWindow.Presenter;
        AppWindow.SetIcon(IconPath);
        AppWindow.TitleBar.PreferredTheme = TitleBarTheme.UseDefaultAppMode;
        var isDesktop = Shown is WindowContent.Desktop;
        if (!isDesktop && server.Scheme != "https")
        {
            store = Enumerable.Range(1, stores.Count + 1).First(n => !stores.Contains(n));
            stores.Add(store.Value);
        }

        void Reload() => coordinator.Retries(this);
        if (isDesktop)
        {
            bar = new Grid { Children = { MainMenu.Make(() => newSession(this), hasAgents, Close, Reload) } };
        }
        else
        {
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 2, Margin = new Thickness(0, 0, 8, 0) };
            if (View is not null)
            {
                pin = new ToggleButton { Content = Symbol("\uE718") };
                Dress(pin, "Keep on Top");
                pin.Click += (_, _) =>
                {
                    KeepsOnTop = pin.IsChecked == true;
                    coordinator.Changed();
                };
                buttons.Children.Add(pin);
            }
            // A chat and a desktop window go back; a file has no place there.
            if (View is SingleView.Chat or SingleView.Panel)
            {
                var back = new Button { Content = Symbol("\uE73F") };
                Dress(back, "Back to Desktop");
                back.Click += (_, _) => _ = coordinator.GoesBack(this);
                buttons.Children.Add(back);
            }
            var more = new Button { Content = Symbol("\uE712"), Flyout = MainMenu.More(() => newSession(this), hasAgents, Reload) };
            Dress(more, "More");
            buttons.Children.Add(more);
            var title = new TitleBar { Title = request.Title, RightHeader = buttons };
            bar = new Grid { Children = { title } };
            ExtendsContentIntoTitleBar = true;
            SetTitleBar(title);
            AppWindow.TitleBar.PreferredHeightOption = TitleBarHeightOption.Tall;
        }

        var rows = new Grid { RowDefinitions = { new() { Height = GridLength.Auto }, new() { Height = new GridLength(1, GridUnitType.Star) } }, Children = { bar, page } };
        Grid.SetRow(page, 1);
        Content = rows;
        MakeWebView();

        Frame = isDesktop ? FirstDesktopFrame() : FirstFrame(request);
        Put(Frame);
        saving = DispatcherQueue.CreateTimer();
        saving.Interval = TimeSpan.FromMilliseconds(300);
        saving.IsRepeating = false;
        saving.Tick += (_, _) =>
        {
            if (isDesktop) preferences.Desktop = Frame;
            else coordinator.Changed();
        };
        AppWindow.Changed += Moved;
        AppWindow.Closing += (_, e) =>
        {
            // The page is asked for what is typed first, and then it closes.
            if (isClosed || isLeaving || View is not SingleView.Chat) return;
            e.Cancel = true;
            ClosesByPerson();
        };
        Closed += (_, _) =>
        {
            isClosed = true;
            closed.TrySetResult();
            saving.Stop();
            if (isDesktop) preferences.Desktop = Frame;
            // Ends the page and its connections.
            webView.Close();
            if (store is { } number) stores.Remove(number);
            coordinator.Closed(this);
        };

        static FontIcon Symbol(string glyph) => new() { Glyph = glyph, FontSize = 14 };
        static void Dress(ButtonBase button, string label)
        {
            button.Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent);
            button.BorderThickness = new Thickness(0);
            button.Padding = new Thickness(8, 6, 8, 6);
            ToolTipService.SetToolTip(button, label);
            AutomationProperties.SetName(button, label);
        }
    }

    private async void ClosesByPerson()
    {
        try { await coordinator.ClosesByPerson(this); }
        catch (Exception e) { Log.Write($"a window was not closed: {e}"); }
    }

    void IWebWindow.Close()
    {
        if (isClosed || isLeaving) return;
        isLeaving = true;
        Close();
    }

    public void MoveTo(SingleView view) => Shown = new WindowContent.Single(view);

    // Place

    [LibraryImport("user32.dll")]
    private static partial uint GetDpiForWindow(nint window);
    [LibraryImport("user32.dll")]
    private static partial nint GetForegroundWindow();
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static partial bool SetForegroundWindow(nint window);

    public bool IsInFront => !isClosed && GetForegroundWindow() == handle;

    public void BringForward()
    {
        if (isClosed) return;
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } window) window.Restore();
        Activate();
        SetForegroundWindow(handle);
    }

    public bool KeepsOnTop
    {
        get => presenter is OverlappedPresenter { IsAlwaysOnTop: true };
        set
        {
            if (presenter is OverlappedPresenter window) window.IsAlwaysOnTop = value;
            if (pin is not null) pin.IsChecked = value;
        }
    }

    private double Scale => GetDpiForWindow(handle) / 96.0;

    private static WindowFrame Area(DisplayArea area) => new(area.WorkArea.X, area.WorkArea.Y, area.WorkArea.Width, area.WorkArea.Height);

    private static List<WindowFrame> Screens()
    {
        // By number: going through this list with foreach fails (microsoft-ui-xaml#6454).
        var all = DisplayArea.FindAll();
        var screens = new List<WindowFrame>();
        for (var i = 0; i < all.Count; i++) screens.Add(Area(all[i]));
        return screens;
    }

    private WindowFrame FirstDesktopFrame() => preferences.Desktop is { } last && last.IsOn(Screens())
        ? last
        : WindowFrame.Default(Area(DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary)), Scale);

    private WindowFrame FirstFrame(WindowRequest request)
    {
        var near = request.Near as WebWindow;
        var scale = near?.Scale ?? Scale;
        var screen = Area(DisplayArea.GetFromWindowId((near ?? this).AppWindow.Id, DisplayAreaFallback.Primary));
        return WindowFrame.Beside(near?.Frame, (int)(request.Width * scale), (int)(request.Height * scale), (int)(40 * scale), screen);
    }

    public void Place(WindowFrame frame)
    {
        if (!frame.IsOn(Screens())) return;
        Frame = frame;
        Put(frame);
    }

    private void Put(WindowFrame to)
    {
        // First to its screen: one with another scale changes the size on the way.
        AppWindow.Move(new PointInt32(to.X, to.Y));
        AppWindow.Resize(new SizeInt32(to.Width, to.Height));
        if (presenter is not OverlappedPresenter window) return;
        window.PreferredMinimumWidth = (int)(360 * Scale);
        window.PreferredMinimumHeight = (int)(280 * Scale);
        if (to.IsMaximized) window.Maximize();
    }

    private void Moved(AppWindow sender, AppWindowChangedEventArgs e)
    {
        if (!e.DidPositionChange && !e.DidSizeChange && !e.DidPresenterChange) return;
        if (sender.Presenter is not OverlappedPresenter { State: var state }) return;
        switch (state)
        {
            case OverlappedPresenterState.Restored: Frame = new(sender.Position.X, sender.Position.Y, sender.Size.Width, sender.Size.Height); break;
            case OverlappedPresenterState.Maximized: Frame = Frame with { IsMaximized = true }; break;
            default: return;
        }
        saving.Stop();
        saving.Start();
    }

    /// <summary>What is above the page takes the page's colour, dark or light.</summary>
    private void Paint((byte R, byte G, byte B) color)
    {
        var isLight = Bridge.IsLight(color);
        var back = Windows.UI.Color.FromArgb(255, color.R, color.G, color.B);
        var front = isLight ? Microsoft.UI.Colors.Black : Microsoft.UI.Colors.White;
        bar.Background = new SolidColorBrush(back);
        // Not for the page: on Auto it must go on seeing the system's.
        bar.RequestedTheme = isLight ? ElementTheme.Light : ElementTheme.Dark;
        var title = AppWindow.TitleBar;
        title.PreferredTheme = isLight ? TitleBarTheme.Light : TitleBarTheme.Dark;
        title.BackgroundColor = title.InactiveBackgroundColor = title.ButtonBackgroundColor = title.ButtonInactiveBackgroundColor = back;
        title.ForegroundColor = title.ButtonForegroundColor = front;
    }

    // Loading

    private void MakeWebView()
    {
        // Nothing white before the page is there.
        script = null;
        webView = new WebView2 { DefaultBackgroundColor = Windows.UI.Color.FromArgb(0, 0, 0, 0) };
        page.Children.Insert(0, webView);
    }

    /// <summary>One for the app. A failure is not kept, so that trying again can help.</summary>
    private static async Task<CoreWebView2Environment> Environment()
    {
        var made = environment ??= CoreWebView2Environment.CreateWithOptionsAsync(null, AppFolder.File("WebView2"), new CoreWebView2EnvironmentOptions
        {
            // Sound without a click first, for spoken replies.
            AdditionalBrowserArguments = "--autoplay-policy=no-user-gesture-required",
        }).AsTask();
        try { return await made; }
        catch
        {
            environment = null;
            throw;
        }
    }

    /// <summary>Loads the page, signed in with the cookie.</summary>
    public async Task Load(LoginCookie? cookie)
    {
        // Twice at once would set up the same view twice.
        if (isStarting || isClosed) return;
        isStarting = true;
        IsLoaded = true;
        ShowOffline(null);
        try
        {
            var core = await Core();
            if (isClosed) return;
            if (cookie is not null) core.CookieManager.AddOrUpdateCookie(Cookie(core, cookie));
            await PrepareScript(core);
            if (isClosed) return;
            // After an update of somora a stored page would start the old client.
            var address = Address;
            var request = core.Environment.CreateWebResourceRequest(address, "GET", null, "");
            request.Headers.SetHeader("Cache-Control", "no-cache");
            core.NavigateWithWebResourceRequest(request);
            webView.Focus(FocusState.Programmatic);
        }
        catch (Exception e)
        {
            if (isClosed) return;
            // WebView2 fails with whatever its parts fail with.
            Log.Write($"no web view: {e}");
            ShowOffline(e.Message);
        }
        finally { isStarting = false; }
    }

    private string Address => Shown switch
    {
        WindowContent.Single(var view) => view.Url(server).OriginalString,
        WindowContent.Page(var url) => url.AbsoluteUri,
        _ => UrlParts.Of(server)!.Appending("web/").ToString(),
    };

    /// <summary>The engine, set up on its first use. It starts only in a window that shows.</summary>
    private async Task<CoreWebView2> Core()
    {
        if (webView.CoreWebView2 is { } there) return there;
        if (!webView.IsLoaded)
        {
            var shown = new TaskCompletionSource();
            webView.Loaded += (_, _) => shown.TrySetResult();
            // Closed before it showed: whoever waits for this goes on.
            if (!webView.IsLoaded) await Task.WhenAny(shown.Task, closed.Task);
            if (isClosed) throw new OperationCanceledException();
        }
        var engine = await Environment();
        if (isClosed) throw new OperationCanceledException();
        await webView.EnsureCoreWebView2Async(engine, Store(engine));
        var core = webView.CoreWebView2;
        var settings = core.Settings;
        settings.IsZoomControlEnabled = false;
        settings.IsPinchZoomEnabled = false;
        settings.IsStatusBarEnabled = false;
        settings.IsBuiltInErrorPageEnabled = false;
        settings.IsGeneralAutofillEnabled = false;
        settings.AreHostObjectsAllowed = false;
#if !DEBUG
        settings.AreDevToolsEnabled = false;
#endif
        core.WebMessageReceived += Received;
        core.NavigationStarting += Starts;
        core.NavigationCompleted += Completed;
        core.NewWindowRequested += WantsWindow;
        core.PermissionRequested += WantsPermission;
        core.DownloadStarting += Downloads;
        core.ProcessFailed += Failed;
        core.DocumentTitleChanged += (_, _) => ShowTitle(core.DocumentTitle);
        core.ContainsFullScreenElementChanged += (_, _) => FillScreen(core.ContainsFullScreenElement);
        return core;
    }

    /// <summary>Kept in memory only. The numbers are used again, so that no more folders
    /// come together than windows were ever open at once.</summary>
    private CoreWebView2ControllerOptions Store(CoreWebView2Environment engine)
    {
        var options = engine.CreateCoreWebView2ControllerOptions();
        if (store is { } number)
        {
            options.ProfileName = $"window-{number}";
            options.IsInPrivateModeEnabled = true;
        }
        return options;
    }

    private CoreWebView2Cookie Cookie(CoreWebView2 core, LoginCookie given)
    {
        var host = server.HostNameType == UriHostNameType.IPv6 ? server.Host : server.IdnHost;
        var cookie = core.CookieManager.CreateCookie(given.Name, given.Value, host, given.Path);
        cookie.IsHttpOnly = given.IsHttpOnly;
        cookie.IsSecure = given.IsSecure;
        cookie.SameSite = CoreWebView2CookieSameSiteKind.Strict;
        if (given.Lifetime is { } time) cookie.Expires = DateTimeOffset.UtcNow.Add(time).ToUnixTimeSeconds();
        return cookie;
    }

    /// <summary>Puts what is wrong in place of the page; null takes it away.</summary>
    public void ShowOffline(string? problem)
    {
        if (offline is not null) page.Children.Remove(offline);
        offline = null;
        webView.Visibility = problem is null ? Visibility.Visible : Visibility.Collapsed;
        if (problem is null) return;
        IsLoaded = false;
        offline = OfflineView.Make(server, problem, () => coordinator.Retries(this));
        page.Children.Add(offline);
    }

    private void ShowTitle(string title)
    {
        if (title.Length == 0) return;
        Title = title;
        if (bar.Children[0] is TitleBar shown) shown.Title = title;
    }

    private void FillScreen(bool isFull)
    {
        bar.Visibility = isFull ? Visibility.Collapsed : Visibility.Visible;
        if (isFull) AppWindow.SetPresenter(AppWindowPresenterKind.FullScreen);
        else AppWindow.SetPresenter(presenter);
    }

    // The page

    /// <summary>Only the page itself gets here: frames have an event of their own.</summary>
    private void Received(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!Uri.TryCreate(e.Source, UriKind.Absolute, out var from) || !ServerAddress.IsSame(from, server)) return;
        try
        {
            using var body = JsonDocument.Parse(e.WebMessageAsJson);
            if (Bridge.ReadLook(body.RootElement) is { } color) Paint(color);
            else if (Bridge.ReadMessage(body.RootElement) is var (id, message))
            {
                // Not inside the view's own event: the answer may open or close windows.
                DispatcherQueue.TryEnqueue(async () =>
                {
                    try
                    {
                        var done = !isClosed && message is not null && await coordinator.Asks(this, message);
                        if (!isClosed) webView.CoreWebView2?.PostWebMessageAsJson(Bridge.Answer(id, done));
                    }
                    catch (Exception problem) { Log.Write($"a page got no answer: {problem}"); }
                });
            }
        }
        catch (JsonException) { /* None of ours. */ }
    }

    private void Starts(CoreWebView2 sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var url))
        {
            if (url.Scheme == "about" || ServerAddress.IsSame(url, server)) return;
            OpenOutside(url);
        }
        e.Cancel = true;
    }

    /// <summary>A page of the same server gets a window of the app.</summary>
    private void WantsWindow(CoreWebView2 sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var url)) return;
        if (ServerAddress.IsSame(url, server)) DispatcherQueue.TryEnqueue(() => coordinator.Opens(url));
        else OpenOutside(url);
    }

    public void Tell(string json) => _ = Run(Bridge.Event(json));

    public void Apply(string key, string? value) => _ = Run(Bridge.Preference(key, value));

    private async Task PrepareScript(CoreWebView2 core)
    {
        await preparing.WaitAsync();
        try
        {
            if (isClosed) return;
            if (script is not null) core.RemoveScriptToExecuteOnDocumentCreated(script);
            script = await core.AddScriptToExecuteOnDocumentCreatedAsync(Bridge.Script(server.Scheme == "https" ? null : preferences.Display, draft, client));
        }
        finally { preparing.Release(); }
    }

    private string? client;
    public string? Client
    {
        set
        {
            if (value == client) return;
            client = value;
            if (IsLoaded) TellClient();
        }
    }

    private async void TellClient()
    {
        try
        {
            if (isClosed || webView.CoreWebView2 is not { } core) return;
            await PrepareScript(core);
            await Run(Bridge.Client(client));
        }
        catch (Exception e) { Log.Write($"the page was not told about this PC: {e.Message}"); }
    }

    /// <summary>What a script gives, as JSON; null when there is no page, or none that answers.</summary>
    private async Task<string?> Run(string text)
    {
        if (isClosed || webView.CoreWebView2 is not { } core) return null;
        try { return await core.ExecuteScriptAsync(text).AsTask().WaitAsync(TimeSpan.FromSeconds(3)); }
        catch (Exception e)
        {
            Log.Write($"the page did not answer: {e.GetType().Name}");
            return null;
        }
    }

    /// <summary>A draft that no page took over yet is still here.</summary>
    public async Task<TypedDraft> Typed() => await Run(Bridge.AskForDraft) is { } answer && answer != "null" ? Bridge.ReadDraft(answer) : new(draft, false);

    public Task TellPerson(string text) => Tell("somora", text);

    public async Task<bool> Shows(SessionRef about) => Shown switch
    {
        WindowContent.Single(SingleView.Chat chat) => chat.IsSame(new SingleView.Chat(about.Agent, about.Session)),
        WindowContent.Desktop => Bridge.IsFront(await Run(Bridge.AskForFront(about.Agent)), about.Session),
        _ => false,
    };

    public static async void OpenOutside(Uri url)
    {
        if (url.Scheme is not ("http" or "https" or "mailto")) return;
        try { await Launcher.LaunchUriAsync(url); }
        catch (Exception e) { Log.Write($"a link was not opened: {e.Message}"); }
    }

    private void Completed(CoreWebView2 sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (e.IsSuccess) draft = null;
        // With a status the server did answer, and its page shows.
        if (e.IsSuccess || e.HttpStatusCode != 0) return;
        // A page that was left for another one, or turned into a download.
        if (e.WebErrorStatus is CoreWebView2WebErrorStatus.OperationCanceled or CoreWebView2WebErrorStatus.ConnectionAborted) return;
        Log.Write($"the page did not load: {e.WebErrorStatus}");
        ShowOffline(Text(e.WebErrorStatus));
    }

    private static string Text(CoreWebView2WebErrorStatus status) => status switch
    {
        CoreWebView2WebErrorStatus.CannotConnect or CoreWebView2WebErrorStatus.ServerUnreachable => Problems.CannotConnect,
        CoreWebView2WebErrorStatus.HostNameNotResolved => Problems.NoSuchHost,
        CoreWebView2WebErrorStatus.Timeout => Problems.TimedOut,
        CoreWebView2WebErrorStatus.Disconnected => Problems.Offline,
        CoreWebView2WebErrorStatus.ConnectionReset => Problems.Lost,
        CoreWebView2WebErrorStatus.CertificateCommonNameIsIncorrect or CoreWebView2WebErrorStatus.CertificateExpired or CoreWebView2WebErrorStatus.CertificateRevoked
            or CoreWebView2WebErrorStatus.CertificateIsInvalid or CoreWebView2WebErrorStatus.ClientCertificateContainsErrors => Problems.NotSecure,
        CoreWebView2WebErrorStatus.ErrorHttpInvalidServerResponse => Problems.BadResponse,
        _ => Problems.Unknown,
    };

    /// <summary>Windows has its own switch for the microphone; the rest WebView2 asks about.</summary>
    private void WantsPermission(CoreWebView2 sender, CoreWebView2PermissionRequestedEventArgs e)
    {
        if (e.PermissionKind == CoreWebView2PermissionKind.Camera) e.State = CoreWebView2PermissionState.Deny;
        if (e.PermissionKind != CoreWebView2PermissionKind.Microphone) return;
        var isOwn = Uri.TryCreate(e.Uri, UriKind.Absolute, out var from) && ServerAddress.IsSame(from, server);
        e.State = isOwn ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
    }

    private void Failed(CoreWebView2 sender, CoreWebView2ProcessFailedEventArgs e)
    {
        Log.Write($"a process of the web view ended: {e.ProcessFailedKind}");
        switch (e.ProcessFailedKind)
        {
            case CoreWebView2ProcessFailedKind.RenderProcessExited:
                sender.Reload();
                break;
            case CoreWebView2ProcessFailedKind.BrowserProcessExited:
                // This view cannot be used again. Not from inside its own event.
                DispatcherQueue.TryEnqueue(() =>
                {
                    if (isClosed) return;
                    page.Children.Remove(webView);
                    webView.Close();
                    MakeWebView();
                    coordinator.Retries(this);
                });
                break;
        }
    }

    // Dialogs and downloads

    /// <summary>The number of the button, the last one when the dialog was dismissed.</summary>
    public Task<int> Ask(string title, string text, params string[] buttons) => Ask(title, new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap }, buttons);

    public async Task<int> Ask(string title, UIElement content, params string[] buttons)
    {
        await asking.WaitAsync();
        try
        {
            if (!page.IsLoaded)
            {
                var shown = new TaskCompletionSource();
                page.Loaded += (_, _) => shown.TrySetResult();
                if (!page.IsLoaded) await Task.WhenAny(shown.Task, closed.Task);
            }
            if (isClosed) return buttons.Length - 1;
            var dialog = new ContentDialog
            {
                XamlRoot = Content.XamlRoot,
                Title = title,
                Content = content,
                CloseButtonText = buttons[^1],
            };
            if (buttons.Length > 1)
            {
                dialog.PrimaryButtonText = buttons[0];
                dialog.DefaultButton = ContentDialogButton.Primary;
            }
            if (buttons.Length > 2) dialog.SecondaryButtonText = buttons[1];
            return await dialog.ShowAsync() switch
            {
                ContentDialogResult.Primary => 0,
                ContentDialogResult.Secondary => 1,
                _ => buttons.Length - 1,
            };
        }
        finally { asking.Release(); }
    }

    /// <summary>The person says where each file goes, as on a Mac.</summary>
    private async void Downloads(CoreWebView2 sender, CoreWebView2DownloadStartingEventArgs e)
    {
        using var answer = e.GetDeferral();
        e.Handled = true;
        try
        {
            var picker = new FileSavePicker(AppWindow.Id) { SuggestedFileName = System.IO.Path.GetFileName(e.ResultFilePath) };
            if (await picker.PickSaveFileAsync() is not { Path: { Length: > 0 } target })
            {
                e.Cancel = true;
                return;
            }
            // Not straight to its place: a file there, which the dialog asked
            // about, must survive a download that breaks off.
            var made = $"{target}.{Guid.NewGuid():N}.part";
            e.ResultFilePath = made;
            var download = e.DownloadOperation;
            download.StateChanged += (_, _) => DownloadChanged(download, made, target);
        }
        catch (Exception problem)
        {
            e.Cancel = true;
            Log.Write($"a download did not start: {problem}");
            _ = TellPerson($"The download failed: {problem.Message}");
        }
    }

    private void DownloadChanged(CoreWebView2DownloadOperation download, string made, string target)
    {
        switch (download.State)
        {
            case CoreWebView2DownloadState.Completed:
                try { File.Move(made, target, overwrite: true); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException)
                {
                    Remove(made);
                    _ = TellPerson($"The file was not saved: {e.Message}");
                }
                break;
            case CoreWebView2DownloadState.Interrupted:
                Remove(made);
                if (download.InterruptReason is not (CoreWebView2DownloadInterruptReason.UserCanceled or CoreWebView2DownloadInterruptReason.UserShutdown)) _ = TellPerson($"The download failed: {download.InterruptReason}");
                break;
        }

        static void Remove(string file)
        {
            try { File.Delete(file); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    private async Task Tell(string title, string text)
    {
        if (isClosed) return;
        try { await Ask(title, text, "OK"); }
        catch (Exception e) { Log.Write($"not told: {e.Message}"); }
    }
}
