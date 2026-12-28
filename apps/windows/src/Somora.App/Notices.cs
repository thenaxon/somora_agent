using System.Security.Cryptography;
using System.Text;
using Somora.Core;

namespace Somora.App;

/// <summary>Where a click on a notice leads.</summary>
internal abstract record NoticeTarget
{
    private NoticeTarget() { }

    public sealed record Chat(SessionRef About) : NoticeTarget;
    public sealed record Card(string Project, string Id) : NoticeTarget;
    public sealed record Link(Uri Url) : NoticeTarget;
    public sealed record Desktop : NoticeTarget;

    /// <param name="info">What the notice carried.</param>
    /// <param name="server">The server in use now. A notice of another one leads nowhere.</param>
    public static NoticeTarget From(IDictionary<string, string> info, Uri? server)
    {
        string? Field(string name) => info.TryGetValue(name, out var value) ? value : null;
        if (server is null || Field("server") != server.OriginalString) return new Desktop();
        if (Field("agent") is { } agent && Field("session") is { } session) return new Chat(new(agent, session));
        if (Field("project") is { } project && Field("card") is { } card) return new Card(project, card);
        if (Uri.TryCreate(Field("url"), UriKind.Absolute, out var url) && url.Scheme == "https") return new Link(url);
        return new Desktop();
    }
}

/// <summary>A notice as it is shown. One of the same kind and name replaces the one before it.</summary>
/// <param name="Info">What a click gives back.</param>
internal sealed record Notice(string Kind, string Name, string Title, string Text, bool HasSound, IReadOnlyDictionary<string, string> Info)
{
    // Windows takes 5 KB for all of it, and shows a few lines.
    private const int TitleLimit = 200, TextLimit = 600, UrlLimit = 1500;

    /// <summary>What Windows knows it by, at most 64 signs.</summary>
    public string Tag => TagOf(Name);
    public static string TagOf(string name) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(name)))[..32];

    public static string NameOf(SessionRef about) => $"{about.Agent}/{about.Session}";
    private static string Shown(SessionRef about) => about.Session == "main" ? about.Agent : $"{about.Agent} · {Session.Name(about.Session)}";
    private static Dictionary<string, string> InfoOf(SessionRef about) => new() { ["agent"] = about.Agent, ["session"] = about.Session };

    public static Notice Reply(SessionRef about, string text) => new("reply", NameOf(about), Fit(Shown(about), TitleLimit), Fit(text, TextLimit), false, InfoOf(about));

    public static Notice Question(SessionRef about, string text) => new("question", NameOf(about), Fit($"{Shown(about)} asks", TitleLimit), Fit(ReplyNotice.Plain(text), TextLimit), true, InfoOf(about));

    public static Notice Inbox(InboxEntry entry)
    {
        Dictionary<string, string> info = [];
        if (entry.Card is var (project, id)) info = new() { ["project"] = project, ["card"] = id };
        else if (entry.Url is { Length: <= UrlLimit } url && url.StartsWith("https://", StringComparison.Ordinal)) info = new() { ["url"] = url };
        return new("inbox", entry.Key, Fit(entry.Title, TitleLimit), Fit(entry.Text, TextLimit), false, info);
    }

    /// <summary>Without what XML cannot hold, and not too long.</summary>
    private static string Fit(string text, int limit)
    {
        var to = new StringBuilder();
        var count = 0;
        foreach (var sign in text.EnumerateRunes())
        {
            if ((Rune.IsControl(sign) && sign.Value is not ('\n' or '\t')) || sign.Value is 0xFFFE or 0xFFFF) continue;
            if (++count > limit) return to.ToString().TrimEnd() + "…";
            to.Append(sign);
        }
        return to.ToString();
    }
}

/// <summary>Shows notices and takes them away.</summary>
internal interface INotices
{
    void Post(Notice notice);
    void Clear(string kind, SessionRef about);
}

/// <summary>Decides what of one server becomes a notice: replies and questions, but not
/// of the chat in front, nor what agents say to each other (`AppDelegate` on a Mac).</summary>
internal sealed class Announcer(Monitor monitor, INotices notices, Func<SessionRef, Task<bool>> isInFront, TimeSpan? moment = null)
{
    private readonly TimeSpan moment = moment ?? TimeSpan.FromSeconds(1.2);
    private readonly Dictionary<SessionRef, CancellationTokenSource> noticed = [];

    /// <summary>Ends what is under way, for another server.</summary>
    public void Stop()
    {
        foreach (var one in noticed.Values) one.Cancel();
        noticed.Clear();
    }

    public void Handle(ActivityEvent happened)
    {
        switch (happened)
        {
            case ActivityEvent.Turn(var about, _):
                Cancel(about);
                var turn = noticed[about] = new CancellationTokenSource();
                Watch(AnnounceReply(about, turn));
                break;
            case ActivityEvent.Seen(var about, _):
                Cancel(about);
                notices.Clear("reply", about);
                break;
            case ActivityEvent.QuestionOpen(var about, _, var text):
                Watch(AnnounceQuestion(about, text));
                break;
            case ActivityEvent.QuestionClosed(var about, _):
                notices.Clear("question", about);
                break;
        }
    }

    private void Cancel(SessionRef about)
    {
        if (noticed.Remove(about, out var before)) before.Cancel();
    }

    private static async void Watch(Task work)
    {
        try { await work; }
        catch (OperationCanceledException) { }
        catch (Exception e) { Log.Write($"no notice: {e.GetType().Name}: {e.Message}"); }
    }

    private async Task AnnounceQuestion(SessionRef about, string text)
    {
        if (!await isInFront(about)) notices.Post(Notice.Question(about, text));
    }

    /// <summary>A moment later: the reply is stored by then, and several events of one
    /// turn become one notice.</summary>
    private async Task AnnounceReply(SessionRef about, CancellationTokenSource turn)
    {
        var cancel = turn.Token;
        await Task.Delay(moment, cancel);
        var isSeen = await isInFront(about);
        cancel.ThrowIfCancellationRequested();
        if (isSeen)
        {
            await monitor.Client.MarkSeen(about, cancel);
            return;
        }
        // The question has a notice of its own.
        if (monitor.Activity.Asking.Contains(about) || !IsUnread(about)) return;
        var events = await monitor.Client.History(about, 200, cancel);
        // Read, or followed by a newer reply, while the text was fetched.
        cancel.ThrowIfCancellationRequested();
        if (ReplyNotice.Text(events) is not { } text || !IsUnread(about)) return;
        noticed.Remove(about);
        notices.Post(Notice.Reply(about, text));
    }

    private bool IsUnread(SessionRef about) => monitor.Activity.AllMarks.TryGetValue(about, out var marks) && marks.IsUnread;
}
