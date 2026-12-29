using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using Microsoft.Windows.System.Power;
using Somora.Core;
using Windows.ApplicationModel.DataTransfer;

namespace Somora.App;

/// <summary>The app as a whole, `AppDelegate` on a Mac. It lives in the tray: closing the
/// last window does not end it.</summary>
public sealed partial class App : Application
{
    /// <summary>For what comes in on other threads.</summary>
    internal static App? Running { get; private set; }

    private readonly LaunchOptions options = new(Environment.GetCommandLineArgs().Skip(1));
    private readonly DispatcherQueue queue = DispatcherQueue.GetForCurrentThread();
    private readonly Notifier notifier = new();
    private readonly TerminalService terminals = TerminalService.Make();
    private readonly TrayMenu menu = new();
    private Tray? tray;
    private Announcer? announcer;
    private ConnectWindow? connectWindow;
    private Monitor? monitor;
    private WindowCoordinator? windows;
    private Device? device;
    private StopKey? stopKey;
    private Updates? updates;
    private DeviceWindow? deviceWindow;
    private ActivityWindow? activityWindow;
    private QuestionWindow? loginProblem;
    /// <summary>Told once for each server and version, not on every check.</summary>
    private string? toldTooOld;

    public App()
    {
        InitializeComponent();
        Running = this;
        UnhandledException += (_, e) => Log.Write($"unhandled: {e.Exception}");
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        // One window may close before the next one opens.
        DispatcherShutdownMode = DispatcherShutdownMode.OnExplicitShutdown;
        try { AppFolder.Make(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Log.Write($"no folder for the app: {e.Message}"); }
        Log.Start();
        Log.Write($"started: {AppVersion.UserAgent}");
        Installed.TellVersion();
        updates = new Updates(UpdateFeed.Make(options.Feed), UpdateStore.Standard, Preferences.Standard, new UpdateWindows(), AppVersion.Text, Quit);

        try { terminals.Start(); }
        catch (Exception e) { Log.Write($"terminals open in the web client: {e.Message}"); }

        menu.OnSession = about => windows?.OpenChat(about);
        menu.OnDesktop = ShowDesktop;
        menu.OnConnect = ConnectToServer;
        menu.OnRemoveHere = () => new RemoveHereWindow().Activate();
        menu.HasServerHere = () => InstallHere.IsInstalled;
        menu.OnQuit = Quit;
        menu.OnDevice = UseThisPC;
        menu.OnActivity = ShowActivity;
        menu.OpensAtLogin = () => OpenAtLogin.IsOn;
        menu.OnLogin = ToggleLogin;
        menu.Updates = updates;
        tray = new Tray(() => menu.Entries(monitor, windows?.Chats ?? [], device), ShowDesktop) { OnStopKey = () => _ = device?.StopByKey() };
        stopKey = new StopKey(tray.Window);
        tray.Show(TrayMenu.Symbol(null));
        notifier.OnOpen = info => queue.TryEnqueue(() => Open(info));
        notifier.Start();
        try { PowerManager.SystemSuspendStatusChanged += (_, _) => Woke(PowerManager.SystemSuspendStatus); }
        catch (Exception e) { Log.Write($"sleep is not noticed: {e.Message}"); }

        if (options.Server is { } given) Use(given, options.Key);
        else if (Preferences.Standard.Server is { } server) Use(server, KeyStore.Key(server));
        else ConnectToServer();
#if DEBUG
        if (options.Device is { } name && device is { } mine) PairForCheck(mine, name);
#endif

        try { if (Program.ClickedNotice(AppInstance.GetCurrent().GetActivatedEventArgs()) is { } info) Open(info); }
        catch (Exception e) { Log.Write($"not known what started the app: {e.Message}"); }
        // Last: its question belongs in front of the windows that just opened.
        _ = updates.Start();
    }

    private async void ToggleLogin()
    {
        if (OpenAtLogin.Toggle() is not { } problem) return;
        var window = loginProblem = new QuestionWindow("somora", "Open at Login could not be changed.", problem, ["OK"]);
        BringForward(window);
        await window.Answer;
        if (loginProblem == window) loginProblem = null;
    }

    /// <summary>A second start handed over to this one. Told on another thread.</summary>
    /// <param name="info">Of the notice that was clicked, if that was it.</param>
    internal void StartedAgain(IDictionary<string, string>? info) => queue.TryEnqueue(() =>
    {
        if (info is null) ShowDesktop();
        else Open(info);
    });

    private void Woke(SystemSuspendStatus status)
    {
        if (status is SystemSuspendStatus.AutoResume or SystemSuspendStatus.ManualResume) queue.TryEnqueue(() =>
        {
            monitor?.Connect();
            device?.Wake();
        });
    }

    private void Quit()
    {
        windows?.Save();
        announcer?.Stop();
        monitor?.Stop();
        if (stopKey is not null) stopKey.IsOn = false;
        device?.Quit();
        connectWindow?.Close();
        CloseOwn();
        windows?.CloseAll();
        notifier.Stop();
        terminals.Dispose();
        tray?.Dispose();
        tray = null;
        // Last: what waits is put in place as soon as this process is gone.
        updates?.Stop();
        Exit();
    }

    private void ShowDesktop()
    {
        if (windows is not null) windows.ShowDesktop();
        else if (connectWindow is not null) connectWindow.Activate();
        else ConnectToServer();
    }

    /// <summary>A notice was clicked.</summary>
    private void Open(IDictionary<string, string> info)
    {
        if (windows is null)
        {
            ShowDesktop();
            return;
        }
        switch (NoticeTarget.From(info, notifier.Server))
        {
            case NoticeTarget.Chat(var about): windows.OpenChat(about); break;
            case NoticeTarget.Card(var project, var id): windows.OpenCard(project, id); break;
            case NoticeTarget.Link(var url): WebWindow.OpenOutside(url); break;
            default: windows.ShowDesktop(); break;
        }
    }

    private async void NewSessionIn(WebWindow window)
    {
        if (monitor is not { Agents.Count: > 0 } from || windows is not { } to) return;
        var front = window.Agent;
        try
        {
            if (await NewSession.Ask(window, from.Agents, front) is not var (agent, name)) return;
            try
            {
                var about = new SessionRef(agent, await from.Client.CreateSession(agent, name));
                // Beside a chat in its own window, the new one gets one too.
                if (front is not null) to.OpenChatInOwnWindow(about);
                else to.OpenChat(about);
            }
            catch (Exception e) { await window.Ask("The session was not created.", Problems.Text(e), "OK"); }
        }
        catch (Exception e) { Log.Write($"no new session: {e.Message}"); }
    }

    // Server

    private static string TooOld(Uri server, string? have, string need)
    {
        var running = have is null ? "runs a somora too old to say its version" : $"runs somora {have}";
        return $"{server.Host} {running}. This app needs {need} or newer. On the computer where your somora server runs, open a terminal and run: somora update. The server restarts, and the app connects again by itself. If someone else runs the server, ask them to update it.";
    }

    private async Task TellTooOld(Uri server, string? have, string need)
    {
        var key = $"{server.OriginalString} {have ?? "-"} {need}";
        if (toldTooOld == key || windows?.Desktop is not WebWindow window) return;
        toldTooOld = key;
        switch (await window.Ask("Your somora server needs an update", TooOld(server, have, need), "Copy Command", "Check Again", "Close"))
        {
            case 0:
                var copied = new DataPackage();
                copied.SetText("somora update");
                Clipboard.SetContent(copied);
                break;
            case 1:
                toldTooOld = null;
                monitor?.Connect();
                break;
        }
    }

    private void Use(Uri server, string? key)
    {
        announcer?.Stop();
        monitor?.Stop();
        device?.Stop();
        CloseOwn();
        monitor?.Client.Dispose();
        windows?.CloseAll();
        var connection = new Monitor(new ServerClient(server, key));
        var next = new WindowCoordinator(server, Preferences.Standard, (owner, request) =>
            new WebWindow(request, owner, Preferences.Standard, NewSessionIn, () => connection.Agents.Count > 0));
        var announces = new Announcer(connection, notifier, next.IsInFront);
        windows = next;
        monitor = connection;
        announcer = announces;
        notifier.Server = server;
        next.OnRetry = connection.Connect;
        var here = new Device(connection.Client, AppFolder.Path, AppFolder.JobOutput);
        device = here;
        next.Client = here.Pairing?.Id;
        void DeviceChanged()
        {
            // The last ones come after the app has turned to another server.
            if (device != here) return;
            tray?.Show(TrayMenu.Symbol(connection, here));
            next.Client = here.Pairing?.Id;
            if (stopKey is not null) stopKey.IsOn = here.NeedsStopKey;
        }
        here.OnStopped = UseThisPC;
        next.OpenTerminal = (tmux, target) => terminals.Open(new TerminalAccess(server, key, tmux, target, IsHere: target is null ? null : here.IsHere(target, tmux)));
        connection.OnChange = () =>
        {
            tray?.Show(TrayMenu.Symbol(connection, here));
            switch (connection.Current)
            {
                case Monitor.State.Offline(var problem):
                    next.IsOffline(problem);
                    break;
                case Monitor.State.ServerTooOld(var have, var need):
                    next.IsOffline(TooOld(server, have, need));
                    _ = TellTooOld(server, have, need);
                    break;
            }
        };
        connection.OnSignedIn = next.SignedIn;
        connection.OnWrongKey = problem => ShowConnect(server, problem.Message);
        connection.OnEvent = announces.Handle;
        connection.OnInboxNews = entry => notifier.Post(Notice.Inbox(entry));
        next.Start();
        connection.Connect();
        // First, so that the window finds the shortcut as it is.
        here.Changed += DeviceChanged;
        DeviceChanged();
        here.Start();
    }

    // This PC

    private void UseThisPC()
    {
        if (device is null)
        {
            ConnectToServer();
            return;
        }
        if (deviceWindow is null)
        {
            var window = new DeviceWindow(device, () => stopKey?.Works == true);
            window.Closed += (_, _) => { if (deviceWindow == window) deviceWindow = null; };
            deviceWindow = window;
        }
        BringForward(deviceWindow);
    }

    private void ShowActivity()
    {
        if (device is null) return;
        if (activityWindow is null)
        {
            var window = new ActivityWindow(device);
            window.Closed += (_, _) => { if (activityWindow == window) activityWindow = null; };
            activityWindow = window;
        }
        BringForward(activityWindow);
    }

    internal static void BringForward(Window window)
    {
        window.Activate();
        WebWindow.SetForegroundWindow(WinRT.Interop.WindowNative.GetWindowHandle(window));
    }

    /// <summary>They show one server's state.</summary>
    private void CloseOwn()
    {
        deviceWindow?.Close();
        activityWindow?.Close();
    }

#if DEBUG
    private static async void PairForCheck(Device device, string name)
    {
        try { await device.Pair(name, AgentLevel.FilesAndCommands, ""); }
        catch (Exception e) { Log.Write($"not paired: {e.Message}"); }
    }
#endif

    private async void ConnectToServer()
    {
        var server = monitor?.Client.Url;
        if (server is null)
        {
            // somora on this very machine is the likely case to suggest.
            var local = new Uri($"http://127.0.0.1:{ServerAddress.DefaultPort}");
            using var probe = new ServerClient(local, null);
            try
            {
                using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await probe.SignIn(limit.Token);
                server = local;
            }
            catch (ServerClient.WrongKey) { server = local; }
            catch (Exception) { /* None here; the person types the address. */ }
        }
        ShowConnect(server, null);
    }

    private void ShowConnect(Uri? server, string? problem)
    {
        connectWindow?.Close();
        // Closing the window ends the wait for an installer.
        var closed = new CancellationTokenSource();
        async Task<string?> SignIn(Uri address, string key)
        {
            try
            {
                using var client = new ServerClient(address, key);
                await client.SignIn();
                KeyStore.Set(key.Length == 0 ? null : key, address);
            }
            catch (Exception e)
            {
                Log.Write($"not signed in: {e.GetType().Name}: {e.Message}");
                return Problems.Text(e);
            }
            Preferences.Standard.Server = address;
            Use(address, key.Length == 0 ? null : key);
            connectWindow?.Close();
            return null;
        }
        var window = new ConnectWindow(server?.OriginalString ?? "", problem, SignIn, async () =>
        {
            using var installer = InstallHere.Start();
            if (installer is null) return "The installer did not open.";
            var waited = await InstallHere.WaitForServer(installer, closed.Token);
            if (waited is { Server: { } local, Key: { } key }) return await SignIn(local, key);
            if (waited.Restart) return "WSL is installed. Restart Windows, then choose Install somora on this PC… again.";
            return waited.Ended ? "The installer ended before somora ran. Choose Install somora on this PC… again to finish; what is done is kept." : null;
        });
        window.Closed += (_, _) =>
        {
            closed.Cancel();
            if (connectWindow == window) connectWindow = null;
        };
        connectWindow = window;
        window.Activate();
    }
}
