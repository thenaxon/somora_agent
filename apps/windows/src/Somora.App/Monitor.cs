using Somora.Core;

namespace Somora.App;

/// <summary>Keeps the app's own connection to the server: whether it answers and takes
/// the key. TODO(phase 3): who is working, what is unread, what the inbox holds. The
/// events come in already, because only they show that the line is alive.</summary>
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

    public Action OnChange { get; set; } = () => { };
    /// <summary>Signed in: the cookie for the web pages (null when none is needed).</summary>
    public Func<LoginCookie?, Task> OnSignedIn { get; set; } = _ => Task.CompletedTask;
    public Action<Exception> OnWrongKey { get; set; } = _ => { };

    public ServerClient Client { get; } = client;
    private CancellationTokenSource? connection;

    /// <summary>Connects now, or again when the person asks. Everything is told on the
    /// thread this is called on, when that one has a queue.</summary>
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
                    if (cancel.IsCancellationRequested || happened is not ActivityEvent.Connected) return;
                    attempt = 0;
                    Current = new State.Online();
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

    private static async Task Pause(double seconds, CancellationToken cancel)
    {
        try { await Task.Delay(TimeSpan.FromSeconds(seconds), cancel); } catch (OperationCanceledException) { }
    }
}
