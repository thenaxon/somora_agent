namespace Somora.Core;

/// <summary>What `actor` is in Swift: one piece of work at a time, and while one waits for
/// something, others get their turn. State that only such work touches needs no lock. What
/// runs here must not use ConfigureAwait(false), or it goes on beside the others.</summary>
internal sealed class Actor
{
    private readonly TaskScheduler scheduler = new ConcurrentExclusiveSchedulerPair().ExclusiveScheduler;

    /// <summary>Goes on at once when it is asked for from inside.</summary>
    public Task<T> Run<T>(Func<Task<T>> work) => TaskScheduler.Current == scheduler ? work() : Queue(work);

    public Task Run(Func<Task> work) => TaskScheduler.Current == scheduler ? work() : Queue(async () =>
    {
        await work();
        return true;
    });

    public Task<T> Get<T>(Func<T> work) => Run(() => Task.FromResult(work()));

    public Task Do(Action work) => Get(() =>
    {
        work();
        return true;
    });

    /// <summary>Behind what waits already, also from inside.</summary>
    public Task<T> Queue<T>(Func<Task<T>> work) => Task.Factory.StartNew(work, CancellationToken.None, TaskCreationOptions.DenyChildAttach, scheduler).Unwrap();
}

/// <summary>Set once, read from anywhere.</summary>
internal sealed class Flag
{
    private volatile bool isSet;
    public bool IsSet => isSet;
    public void Set() => isSet = true;
}
