namespace Somora.App;

/// <summary>What the person has chosen about updates, and what is known of them.</summary>
/// <param name="HasStarted">The question comes at the second start, as Sparkle does it.</param>
/// <param name="Checks">Null until the person has answered.</param>
/// <param name="Downloads">New versions are downloaded without asking and installed on quit.</param>
internal sealed record UpdateChoices(bool HasStarted = false, bool? Checks = null, bool Downloads = false, DateTimeOffset? LastCheck = null, string? Skipped = null);

internal enum UpdateAnswer
{
    Later,
    Install,
    Skip,
}

/// <summary>What the person sees of updates. The app's windows, or a stand-in in a test.</summary>
internal interface IUpdateWindows
{
    /// <summary>Whether the app may look by itself, and download too. Null: closed without an answer.</summary>
    Task<(bool Checks, bool Downloads)?> MayCheck();
    /// <param name="isReady">It is downloaded and waits.</param>
    /// <param name="downloads">The box for doing so without asking; null: there is none.</param>
    Task<(UpdateAnswer Answer, bool? Downloads)> Offer(string version, string have, bool isReady, bool? downloads);
    IUpdateProgress Progress(string title);
    Task Tell(string title, string text);
    /// <summary>The one that is open, if any.</summary>
    void BringForward();
}

/// <summary>Gone when it is disposed.</summary>
internal interface IUpdateProgress : IDisposable
{
    /// <summary>The person has closed it or clicked Cancel.</summary>
    CancellationToken Cancelled { get; }
    /// <param name="part">Null: nobody knows how much is left.</param>
    void Show(string text, double? part = null, string? detail = null);
    /// <summary>Waits for "Install and Relaunch"; false: closed.</summary>
    Task<bool> IsReady();
}

/// <summary>New versions, as Sparkle offers them on a Mac. The feed is on somora.ai, the files
/// on GitHub. The app asks the person once whether to look by itself (daily); "Check for
/// Updates…" looks now. All of it on the app's thread.</summary>
/// <param name="feed">Null: this build has none and never looks.</param>
/// <param name="quit">Ends the app; the new version is then put in place.</param>
internal sealed class Updates(UpdateFeed? feed, UpdateStore store, Preferences preferences, IUpdateWindows windows, string version, Action quit)
{
    private const string Name = "somora";
    private static readonly TimeSpan Daily = TimeSpan.FromDays(1);
    /// <summary>A version that waits for "Quit somora" this long is offered, as Sparkle does.</summary>
    private static readonly TimeSpan Impatience = TimeSpan.FromDays(7);

    private readonly CancellationTokenSource stop = new();
    private bool isBusy;
    /// <summary>Busy without a window that could come forward.</summary>
    private bool isSilent;
    private bool isStarted;
    private bool isInstalling;
    private volatile bool isUnpacking;

    /// <summary>In tests the time does not pass by itself.</summary>
    public Func<DateTimeOffset> Now { get; init; } = () => DateTimeOffset.Now;

    public bool Running => feed is not null;
    public bool CanCheck => Running && !(isBusy && isSilent);

    /// <summary>Looks by itself once a day; the person's answer to the first question,
    /// changed later in the menu.</summary>
    public bool Automatic
    {
        get => Choices.Checks == true;
        set
        {
            Choices = Choices with { Checks = value };
            if (value) _ = LookIfDue();
        }
    }

    private UpdateChoices Choices
    {
        get => preferences.Updates;
        set => preferences.Updates = value;
    }

    public async Task Start()
    {
        if (feed is null || isStarted) return;
        isStarted = true;
        if (store.Ready is not { } staged || !UpdateStore.IsNewer(staged.Version, version)) store.Clear();
        else store.Tidy();
        var isFirst = !Choices.HasStarted;
        Choices = Choices with { HasStarted = true };
        await Busy(isSilent: false, async () =>
        {
            if (store.TakeReport() is { } problem) await windows.Tell("Update Error!", problem);
            if (isFirst || Choices.Checks is not null) return;
            if (await windows.MayCheck() is var (checks, downloads)) Choices = Choices with { Checks = checks, Downloads = checks && downloads };
        });
        while (!stop.IsCancellationRequested)
        {
            await LookIfDue();
            // Not one long wait: it would stand still while the PC sleeps.
            try { await Task.Delay(TimeSpan.FromMinutes(30), stop.Token); }
            catch (OperationCanceledException) { return; }
        }
    }

    /// <summary>With "Quit somora": what waits is put in place once the app is gone. While
    /// terminals or background commands run, it goes on waiting.</summary>
    public void Stop()
    {
        stop.Cancel();
        if (feed is not null && !isInstalling && store.Ready is { } staged && UpdateStore.IsNewer(staged.Version, version) && !store.IsInUse) store.Install(relaunches: false);
    }

    public Task Check()
    {
        if (!isBusy) return Busy(isSilent: false, () => Look(byPerson: true));
        windows.BringForward();
        return Task.CompletedTask;
    }

    /// <summary>Also called by tests, for the time that passes.</summary>
    public Task LookIfDue()
    {
        if (feed is null || !Automatic || isBusy) return Task.CompletedTask;
        // One in the future: the clock was wrong.
        if (Choices.LastCheck is { } last && last <= Now() && Now() - last < Daily) return Task.CompletedTask;
        return Busy(isSilent: true, () => Look(byPerson: false));
    }

    private async Task Busy(bool isSilent, Func<Task> work)
    {
        if (isBusy) return;
        isBusy = true;
        this.isSilent = isSilent;
        try { await work(); }
        catch (OperationCanceledException) { }
        catch (Exception e)
        {
            Log.Write($"updates: {e.Message}{(e.InnerException is null ? "" : $" ({e.InnerException.Message})")}");
            // What was found by itself fails by itself: the next look tries again.
            if (!this.isSilent) await windows.Tell("Update Error!", e is UpdateProblem ? e.Message : "An error occurred while running the updater. Please try again later.");
        }
        finally { isBusy = false; }
    }

    private async Task Look(bool byPerson)
    {
        Update? found;
        using (var progress = byPerson ? windows.Progress("Checking for updates…") : null) found = await feed!.Look(progress?.Cancelled ?? stop.Token);
        Choices = Choices with { LastCheck = Now() };
        if (found is null)
        {
            if (byPerson) await windows.Tell("You’re up to date!", $"{Name} {version} is currently the newest version available.");
            return;
        }
        if (!byPerson && found.Version == Choices.Skipped) return;
        var waiting = store.Ready is { } staged && staged.Version == found.Version ? staged : null;
        if (!byPerson)
        {
            if (waiting is not null && Now() - waiting.Since < Impatience) return;
            if (waiting is null && Choices.Downloads)
            {
                using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
                limit.CancelAfter(TimeSpan.FromHours(1));
                await Get(found, null, limit.Token);
                Log.Write($"version {found.Version} is installed when somora quits");
                return;
            }
            isSilent = false;
        }
        var (answer, downloads) = await windows.Offer(found.Version, version, waiting is not null, Automatic ? Choices.Downloads : null);
        if (downloads is { } chosen) Choices = Choices with { Downloads = chosen };
        switch (answer)
        {
            case UpdateAnswer.Skip:
                Choices = Choices with { Skipped = found.Version };
                if (waiting is not null) store.Clear();
                break;
            case UpdateAnswer.Install when waiting is not null:
                await Install();
                break;
            case UpdateAnswer.Install:
                await Fetch(found);
                break;
        }
    }

    private async Task Fetch(Update update)
    {
        bool isWanted;
        using (var progress = windows.Progress($"Updating {Name}"))
        {
            progress.Show("Downloading update…");
            await Get(update, progress, progress.Cancelled);
            progress.Show("Ready to Install", 1);
            isWanted = await progress.IsReady();
        }
        // Else it is installed when somora quits.
        if (isWanted) await Install();
    }

    private async Task Get(Update update, IUpdateProgress? progress, CancellationToken cancel)
    {
        store.Make();
        var screen = progress is null ? null : new Progress<(long Have, long Of)>(p =>
        {
            if (!cancel.IsCancellationRequested && !isUnpacking) progress.Show("Downloading update…", p.Of > 0 ? (double)p.Have / p.Of : null, $"{Megabytes(p.Have)} of {Megabytes(p.Of)}");
        });
        isUnpacking = false;
        var told = -1L;
        await feed!.Download(update, store.Download, (have, of) =>
        {
            // It tells of every 32 KB.
            var step = of > 0 ? have * 200 / of : have >> 20;
            if (Interlocked.Exchange(ref told, step) != step) ((IProgress<(long, long)>?)screen)?.Report((have, of));
        }, cancel);
        cancel.ThrowIfCancellationRequested();
        isUnpacking = true;
        progress?.Show("Extracting update…");
        await Task.Run(() => store.Unpack(update.Version), CancellationToken.None);
    }

    private static string Megabytes(long bytes) => (bytes / 1_000_000.0).ToString("0.0", System.Globalization.CultureInfo.CurrentCulture) + " MB";

    private async Task Install()
    {
        if (store.IsInUse)
        {
            await windows.Tell("Update Error!", "Terminals or background commands of agents are still running, and they use files of somora. Close the terminals, stop the commands in \"This PC…\", and try again. Otherwise the update is installed the next time somora quits without them.");
            return;
        }
        if (!store.Install(relaunches: true)) throw new UpdateProblem("An error occurred while starting the installer. Please try again later.");
        isInstalling = true;
        quit();
    }
}
