using Somora.Core;

namespace Somora.App;

/// <summary>Keeps the app's own connection to the server: whether it answers, who is
/// working, what is unread, what the inbox holds.</summary>
internal sealed class Monitor(ServerClient client)
{
    public abstract record State
    {
        public sealed record Connecting : State;
        public sealed record Online : State;
        public sealed record Offline(string Problem) : State;
        /// <summary>The server runs an older somora than this app needs
        /// (<paramref name="Have"/> is null when it is too old to say).</summary>
        public sealed record ServerTooOld(string? Have, string Need) : State;
    }

    /// <summary>The oldest server this app works with. Raised only when the app starts to
    /// use something a server must have.</summary>
    public const string MinimumServer = "2026.1221.4";

    private State current = new State.Connecting();
    public State Current
    {
        get => current;
        private set
        {
            if (value == current) return;
            current = value;
            OnChange();
        }
    }

    private Activity activity = new();
    /// <summary>Never changed in place: after each change it is another one.</summary>
    public Activity Activity
    {
        get => activity;
        private set
        {
            if (value.Equals(activity)) return;
            activity = value;
            OnChange();
        }
    }

    public IReadOnlyList<AgentInfo> Agents { get; private set; } = [];
    public IReadOnlyList<InboxEntry> Inbox { get; private set; } = [];
    /// <summary>Each agent's recent sessions, for the menu.</summary>
    public IReadOnlyDictionary<string, IReadOnlyList<RecentSession>> Recent { get; private set; } = new Dictionary<string, IReadOnlyList<RecentSession>>();

    /// <summary>How many agents have something unread or a question. Agents, as the dots
    /// on the desktop: not every old session.</summary>
    public int Waiting => Activity.Unread.Union(Activity.Asking).Select(s => s.Agent).Distinct().Count();

    public Action OnChange { get; set; } = () => { };
    /// <summary>Signed in: the cookie for the web pages (null when none is needed).</summary>
    public Func<LoginCookie?, Task> OnSignedIn { get; set; } = _ => Task.CompletedTask;
    public Action<Exception> OnWrongKey { get; set; } = _ => { };

    public Action<ActivityEvent> OnEvent { get; set; } = _ => { };
    public Action<InboxEntry> OnInboxNews { get; set; } = _ => { };

    public ServerClient Client { get; } = client;
    private readonly InboxAnnouncer announcer = new();
    private CancellationTokenSource? connection;
    private CancellationTokenSource? refresh;

    /// <summary>Connects now, or again: after sleep, or when the person asks. Call it on
    /// a thread with a queue: everything is told there, one after the other.</summary>
    public void Connect()
    {
        Stop();
        connection = new CancellationTokenSource();
        _ = Run(connection.Token);
    }

    public void Stop()
    {
        connection?.Cancel();
        connection = null;
        refresh?.Cancel();
        refresh = null;
    }

    private async Task Run(CancellationToken cancel)
    {
        var attempt = 0;
        while (!cancel.IsCancellationRequested)
        {
            try
            {
                var cookie = await Client.SignIn(cancel);
                // Checked on every connect: after an update, a restart, or
                // another server, an earlier answer says nothing.
                var have = await Client.Version(cancel);
                if (cancel.IsCancellationRequested) return;
                if (!ServerVersion.Satisfies(have, MinimumServer))
                {
                    Current = new State.ServerTooOld(have, MinimumServer);
                    await Pause(60, cancel);
                    continue;
                }
                await OnSignedIn(cookie);
                await Client.Events(happened =>
                {
                    if (cancel.IsCancellationRequested) return;
                    if (happened is ActivityEvent.Connected)
                    {
                        attempt = 0;
                        Current = new State.Online();
                        RefreshAll();
                    }
                    if (happened is ActivityEvent.Card) RefreshAll(after: 1);
                    Change(a => a.Apply(happened));
                    OnEvent(happened);
                }, cancel);
                if (cancel.IsCancellationRequested) return;
                Current = new State.Offline("The server ended the connection.");
            }
            catch (Exception) when (cancel.IsCancellationRequested) { return; }
            catch (ServerClient.WrongKey e)
            {
                Current = new State.Offline(e.Message);
                OnWrongKey(e);
                return;
            }
            catch (Exception e)
            {
                Log.Write($"not connected: {e.GetType().Name}: {e.Message}");
                Current = new State.Offline(Problems.Text(e));
            }
            attempt++;
            await Pause(Math.Min(10, attempt), cancel);
        }
    }

    private void Change(Action<Activity> change)
    {
        var next = Activity.Copy();
        change(next);
        Activity = next;
    }

    /// <summary>Reads the lists now and then once a minute.</summary>
    private void RefreshAll(double after = 0)
    {
        refresh?.Cancel();
        refresh = new CancellationTokenSource();
        _ = Refresh(after, refresh.Token);
    }

    private async Task Refresh(double after, CancellationToken cancel)
    {
        // Not inside the event that asked for it.
        await Task.Yield();
        await Pause(after, cancel);
        while (!cancel.IsCancellationRequested)
        {
            Change(a => a.ListIsAskedFor());
            if (await Read(Client.Sessions) is ({ } marks, { } recent))
            {
                Change(a => a.Merge(marks));
                if (!IsSame(recent, Recent))
                {
                    Recent = recent;
                    OnChange();
                }
            }
            if (await Read(Client.Agents) is { } agents && !agents.SequenceEqual(Agents))
            {
                Agents = agents;
                OnChange();
            }
            if (await Read(Client.Inbox) is { } entries)
            {
                if (!entries.SequenceEqual(Inbox))
                {
                    Inbox = entries;
                    OnChange();
                }
                foreach (var entry in announcer.News(entries)) OnInboxNews(entry);
            }
            await Pause(60, cancel);
        }

        // Without an answer what was known stays.
        async Task<T?> Read<T>(Func<CancellationToken, Task<T>> ask)
        {
            if (cancel.IsCancellationRequested) return default;
            try
            {
                var answer = await ask(cancel);
                return cancel.IsCancellationRequested ? default : answer;
            }
            catch (Exception) when (cancel.IsCancellationRequested) { return default; }
            catch (Exception e)
            {
                Log.Write($"a list was not read: {e.GetType().Name}: {e.Message}");
                return default;
            }
        }
    }

    private static bool IsSame(IReadOnlyDictionary<string, IReadOnlyList<RecentSession>> a, IReadOnlyDictionary<string, IReadOnlyList<RecentSession>> b) =>
        a.Count == b.Count && a.All(e => b.TryGetValue(e.Key, out var other) && e.Value.SequenceEqual(other));

    private static async Task Pause(double seconds, CancellationToken cancel)
    {
        try { await Task.Delay(TimeSpan.FromSeconds(seconds), cancel); } catch (OperationCanceledException) { }
    }
}
