using Microsoft.Windows.AppNotifications;
using Microsoft.Windows.AppNotifications.Builder;
using Somora.Core;

namespace Somora.App;

/// <summary>Notices about replies, questions and the inbox, as Windows shows them. What
/// becomes one is decided in <see cref="Announcer"/>.</summary>
internal sealed class Notifier : INotices
{
    /// <summary>What a clicked notice carried. Told on another thread.</summary>
    public Action<IDictionary<string, string>> OnOpen { get; set; } = _ => { };

    private bool isReady;
    private Uri? server;

    /// <summary>The server connected now. A notice of another one leads nowhere.</summary>
    public Uri? Server
    {
        get => server;
        set
        {
            if (server is not null && server != value) Do(m => m.RemoveAllAsync().AsTask());
            server = value;
        }
    }

    /// <summary>Before the app asks what it was started with: only then does that say
    /// which notice was clicked.</summary>
    public void Start()
    {
        try
        {
            // Not in an app that runs as administrator.
            if (!AppNotificationManager.IsSupported())
            {
                Log.Write("no notifications: Windows does not support them here");
                return;
            }
            var manager = AppNotificationManager.Default;
            // The order counts: registered first, a click would start another app.
            manager.NotificationInvoked += (_, e) => OnOpen(new Dictionary<string, string>(e.Arguments));
            // Without a package this is where Windows gets the app's name and picture.
            manager.Register("somora", new Uri(System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "somora.png")));
            isReady = true;
            if (manager.Setting != AppNotificationSetting.Enabled) Log.Write($"notifications are switched off for somora: {manager.Setting}");
        }
        catch (Exception e) { Log.Write($"no notifications: {e.Message}"); }
    }

    /// <summary>What is still shown then starts the app when it is clicked.</summary>
    public void Stop()
    {
        if (!isReady) return;
        isReady = false;
        try { AppNotificationManager.Default.Unregister(); }
        catch (Exception e) { Log.Write($"notifications did not end: {e.Message}"); }
    }

    public void Post(Notice notice)
    {
        if (!isReady) return;
        try
        {
            var builder = new AppNotificationBuilder().AddText(notice.Title).AddText(notice.Text).SetTag(notice.Tag).SetGroup(notice.Kind);
            foreach (var (name, value) in notice.Info) builder.AddArgument(name, value);
            builder.AddArgument("server", server?.OriginalString ?? "");
            if (!notice.HasSound) builder.MuteAudio();
            AppNotificationManager.Default.Show(builder.BuildNotification());
        }
        catch (Exception e) { Log.Write($"notice not shown: {e.Message}"); }
    }

    public void Clear(string kind, SessionRef about) => Do(m => m.RemoveByTagAndGroupAsync(Notice.TagOf(Notice.NameOf(about)), kind).AsTask());

    private async void Do(Func<AppNotificationManager, Task> work)
    {
        if (!isReady) return;
        try { await work(AppNotificationManager.Default); }
        catch (Exception e) { Log.Write($"notices were not removed: {e.Message}"); }
    }
}
