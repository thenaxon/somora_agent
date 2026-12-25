using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Somora.Core;
using Windows.ApplicationModel.DataTransfer;

namespace Somora.App;

/// <summary>The app as a whole, `AppDelegate` on a Mac. TODO(phase 3): the tray, notices
/// and a life without windows; until then the app ends with its last window.</summary>
public sealed partial class App : Application
{
    private readonly LaunchOptions options = new(Environment.GetCommandLineArgs().Skip(1));
    private readonly DispatcherQueue queue = DispatcherQueue.GetForCurrentThread();
    private ConnectWindow? connectWindow;
    private Monitor? monitor;
    private WindowCoordinator? windows;
    /// <summary>Told once for each server and version, not on every check.</summary>
    private string? toldTooOld;

    public App()
    {
        InitializeComponent();
        UnhandledException += (_, e) => Log.Write($"unhandled: {e.Exception}");
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        // One window may close before the next one opens.
        DispatcherShutdownMode = DispatcherShutdownMode.OnExplicitShutdown;
        try { AppFolder.Make(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Log.Write($"no folder for the app: {e.Message}"); }
        Log.Start();
        Log.Write("started");

        if (options.Server is { } given) Use(given, options.Key);
        else if (Preferences.Standard.Server is { } server) Use(server, KeyStore.Key(server));
        else ConnectToServer();
    }

    /// <summary>Not at once: another window may be about to open.</summary>
    private void EndWithoutWindows() => queue.TryEnqueue(() =>
    {
        if (connectWindow is null && windows?.HasWindows != true) Exit();
    });

    private void Quit()
    {
        connectWindow?.Close();
        windows?.CloseAll();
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
        if (toldTooOld == key || windows?.Desktop is not { } window) return;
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
        monitor?.Stop();
        monitor?.Client.Dispose();
        windows?.CloseAll();
        var next = new WindowCoordinator(server);
        var connection = new Monitor(new ServerClient(server, key));
        windows = next;
        monitor = connection;
        next.OnRetry = connection.Connect;
        next.OnConnect = ConnectToServer;
        next.OnQuit = Quit;
        next.OnClosed = EndWithoutWindows;
        connection.OnChange = () =>
        {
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
        next.ShowDesktop();
        connection.Connect();
    }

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
        var window = new ConnectWindow(server?.OriginalString ?? "", problem, async (address, key) =>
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
        });
        window.Closed += (_, _) =>
        {
            if (connectWindow == window) connectWindow = null;
            EndWithoutWindows();
        };
        connectWindow = window;
        window.Activate();
    }
}
