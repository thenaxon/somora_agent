using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using Microsoft.Windows.AppNotifications;

namespace Somora.App;

/// <summary>The start. The app runs once for each person who is signed in: a second start
/// brings the first one forward and ends.</summary>
internal static partial class Program
{
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool AllowSetForegroundWindow(uint process);

    /// <summary>The installer and the uninstaller ask for it, so that they do not touch files
    /// in use (AppMutex in scripts/installer.iss).</summary>
    private static Mutex? running;

    [STAThread]
    private static void Main(string[] arguments)
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();
        var options = new LaunchOptions(arguments);
        if (options.Removes)
        {
            Installed.Forget();
            return;
        }
        var first = AppInstance.FindOrRegisterForKey("somora");
        if (!first.IsCurrent)
        {
            // Only the program the person just started may let another one
            // come forward.
            AllowSetForegroundWindow(first.ProcessId);
            var started = AppInstance.GetCurrent().GetActivatedEventArgs();
            // On another thread: this one waits, and .NET lets COM through meanwhile.
            Task.Run(() => first.RedirectActivationToAsync(started).AsTask()).Wait(TimeSpan.FromSeconds(10));
            return;
        }
#if DEBUG
        var isUpdated = options.Feed is not null;
#else
        const bool isUpdated = true;
#endif
        if (isUpdated && UpdateStore.Standard.InstallAtStart(AppVersion.Text)) return;
        running = new Mutex(false, "ai.somora.windows");
        first.Activated += (_, e) => App.Running?.StartedAgain(ClickedNotice(e));
        Application.Start(start =>
        {
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            _ = new App();
        });
    }

    /// <summary>What the notice carried whose click started the app, else null.</summary>
    public static IDictionary<string, string>? ClickedNotice(AppActivationArguments? started) =>
        started is { Kind: ExtendedActivationKind.AppNotification, Data: AppNotificationActivatedEventArgs clicked } ? new Dictionary<string, string>(clicked.Arguments) : null;
}
