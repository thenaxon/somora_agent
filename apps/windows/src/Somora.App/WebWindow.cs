using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using Microsoft.Windows.Storage.Pickers;
using Somora.Core;
using Windows.Graphics;
using Launcher = Windows.System.Launcher;

namespace Somora.App;

/// <summary>A window that shows the web desktop. TODO(phase 3): the other contents, their
/// title buttons, and the title bar in the page's colour.</summary>
internal sealed partial class WebWindow : Window
{
    public static string IconPath { get; } = System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "somora.ico");

    private static Task<CoreWebView2Environment>? environment;

    /// <summary>True once the page was asked for; false again when it failed.</summary>
    public bool IsLoaded { get; private set; }

    private readonly Uri server;
    private readonly WindowCoordinator coordinator;
    private readonly Grid page = new();
    private readonly MenuBar menu;
    private readonly AppWindowPresenter presenter;
    private readonly DispatcherQueueTimer saving;
    /// <summary>Only one dialog can be open in a window; the next one waits.</summary>
    private readonly SemaphoreSlim asking = new(1, 1);
    private WebView2 webView = new();
    private UIElement? offline;
    private WindowFrame frame;
    private bool isStarting;
    private bool isClosed;

    public WebWindow(Uri server, WindowCoordinator coordinator)
    {
        this.server = server;
        this.coordinator = coordinator;
        Title = "somora";
        SystemBackdrop = new MicaBackdrop();
        presenter = AppWindow.Presenter;
        AppWindow.SetIcon(IconPath);
        AppWindow.TitleBar.PreferredTheme = TitleBarTheme.UseDefaultAppMode;

        menu = MainMenu.Make(() => coordinator.OnConnect(), () => coordinator.Retries(this), () => coordinator.OnQuit());
        var rows = new Grid { RowDefinitions = { new() { Height = GridLength.Auto }, new() { Height = new GridLength(1, GridUnitType.Star) } }, Children = { menu, page } };
        Grid.SetRow(page, 1);
        Content = rows;
        MakeWebView();

        saving = DispatcherQueue.CreateTimer();
        saving.Interval = TimeSpan.FromMilliseconds(300);
        saving.IsRepeating = false;
        saving.Tick += (_, _) => Preferences.Standard.Desktop = frame;
        frame = Place();
        AppWindow.Changed += Moved;
        Closed += (_, _) =>
        {
            isClosed = true;
            saving.Stop();
            Preferences.Standard.Desktop = frame;
            // Ends the page and its connections.
            webView.Close();
            coordinator.Closed();
        };
    }

    // Place

    [LibraryImport("user32.dll")]
    private static partial uint GetDpiForWindow(nint window);

    /// <summary>Where it was the last time, if that is still on a screen.</summary>
    private WindowFrame Place()
    {
        static WindowFrame Area(DisplayArea area) => new(area.WorkArea.X, area.WorkArea.Y, area.WorkArea.Width, area.WorkArea.Height);
        var scale = GetDpiForWindow(WinRT.Interop.WindowNative.GetWindowHandle(this)) / 96.0;
        // By number: going through this list with foreach fails (microsoft-ui-xaml#6454).
        var all = DisplayArea.FindAll();
        var screens = new List<WindowFrame>();
        for (var i = 0; i < all.Count; i++) screens.Add(Area(all[i]));

        var to = Preferences.Standard.Desktop is { } last && last.IsOn(screens)
            ? last
            : WindowFrame.Default(Area(DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary)), scale);
        // First to its screen: one with another scale changes the size on the way.
        AppWindow.Move(new PointInt32(to.X, to.Y));
        AppWindow.Resize(new SizeInt32(to.Width, to.Height));
        if (presenter is OverlappedPresenter window)
        {
            window.PreferredMinimumWidth = (int)(360 * scale);
            window.PreferredMinimumHeight = (int)(280 * scale);
            if (to.IsMaximized) window.Maximize();
        }
        return to;
    }

    private void Moved(AppWindow sender, AppWindowChangedEventArgs e)
    {
        if (sender.Presenter is not OverlappedPresenter { State: var state }) return;
        switch (state)
        {
            case OverlappedPresenterState.Restored: frame = new(sender.Position.X, sender.Position.Y, sender.Size.Width, sender.Size.Height); break;
            case OverlappedPresenterState.Maximized: frame = frame with { IsMaximized = true }; break;
            default: return;
        }
        saving.Stop();
        saving.Start();
    }

    // Loading

    private void MakeWebView()
    {
        // Nothing white before the page is there.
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
            // After an update of somora a stored page would start the old client.
            var address = UrlParts.Of(server)!.Appending("web/").ToString();
            var request = core.Environment.CreateWebResourceRequest(address, "GET", null, "");
            request.Headers.SetHeader("Cache-Control", "no-cache");
            core.NavigateWithWebResourceRequest(request);
            webView.Focus(FocusState.Programmatic);
        }
        catch (Exception e)
        {
            // WebView2 fails with whatever its parts fail with.
            Log.Write($"no web view: {e}");
            if (!isClosed) ShowOffline(e.Message);
        }
        finally { isStarting = false; }
    }

    /// <summary>The engine, set up on its first use. It starts only in a window that shows.</summary>
    private async Task<CoreWebView2> Core()
    {
        if (webView.CoreWebView2 is { } there) return there;
        if (!webView.IsLoaded)
        {
            var shown = new TaskCompletionSource();
            webView.Loaded += (_, _) => shown.TrySetResult();
            if (!webView.IsLoaded) await shown.Task;
        }
        await webView.EnsureCoreWebView2Async(await Environment());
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
        core.DocumentTitleChanged += (_, _) => { if (core.DocumentTitle.Length > 0) Title = core.DocumentTitle; };
        core.ContainsFullScreenElementChanged += (_, _) => FillScreen(core.ContainsFullScreenElement);
        await core.AddScriptToExecuteOnDocumentCreatedAsync(Bridge.Script);
        return core;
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

    private void FillScreen(bool isFull)
    {
        menu.Visibility = isFull ? Visibility.Collapsed : Visibility.Visible;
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
            if (PageMessage.Parse(body.RootElement) is { } message) coordinator.Asks(message);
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

    /// <summary>TODO(phase 3): a page of the same server gets a window of the app.</summary>
    private void WantsWindow(CoreWebView2 sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var url)) OpenOutside(url);
    }

    private static async void OpenOutside(Uri url)
    {
        if (url.Scheme is not ("http" or "https" or "mailto")) return;
        try { await Launcher.LaunchUriAsync(url); }
        catch (Exception e) { Log.Write($"a link was not opened: {e.Message}"); }
    }

    private void Completed(CoreWebView2 sender, CoreWebView2NavigationCompletedEventArgs e)
    {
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
    public async Task<int> Ask(string title, string text, params string[] buttons)
    {
        await asking.WaitAsync();
        try
        {
            if (!page.IsLoaded)
            {
                var shown = new TaskCompletionSource();
                page.Loaded += (_, _) => shown.TrySetResult();
                if (!page.IsLoaded) await shown.Task;
            }
            var dialog = new ContentDialog
            {
                XamlRoot = Content.XamlRoot,
                Title = title,
                Content = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap },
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
            Tell($"The download failed: {problem.Message}");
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
                    Tell($"The file was not saved: {e.Message}");
                }
                break;
            case CoreWebView2DownloadState.Interrupted:
                Remove(made);
                if (download.InterruptReason is not (CoreWebView2DownloadInterruptReason.UserCanceled or CoreWebView2DownloadInterruptReason.UserShutdown)) Tell($"The download failed: {download.InterruptReason}");
                break;
        }

        static void Remove(string file)
        {
            try { File.Delete(file); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    private async void Tell(string text)
    {
        if (isClosed) return;
        try { await Ask("somora", text, "OK"); }
        catch (Exception e) { Log.Write($"not told: {e.Message}"); }
    }
}
