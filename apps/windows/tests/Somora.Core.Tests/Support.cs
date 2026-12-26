using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace Somora.Core.Tests;

/// <summary>What starts processes or measures time runs one after the other, and not
/// beside anything else.</summary>
[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class OneAtATime
{
    public const string Name = "one at a time";
}

/// <summary>Runs commands of a POSIX shell. The counterparts for Windows are in
/// WindowsDeviceTests.cs.</summary>
public sealed class DeviceFactAttribute : FactAttribute
{
    public DeviceFactAttribute()
    {
        if (OperatingSystem.IsWindows()) Skip = "Needs a POSIX shell";
        Timeout = 60_000;
    }
}

/// <summary>About Windows itself, so it only means something there.</summary>
public sealed class WindowsFactAttribute : FactAttribute
{
    public WindowsFactAttribute()
    {
        if (!OperatingSystem.IsWindows()) Skip = "Only on Windows";
    }
}

/// <summary>Uses windows on the desktop of the person, with the real Cua Driver, and so only
/// runs when asked for: SOMORA_SCREEN_TEST=1.</summary>
public sealed class DesktopFactAttribute : FactAttribute
{
    public DesktopFactAttribute()
    {
        if (!OperatingSystem.IsWindows()) Skip = "Only on Windows";
        else if (Environment.GetEnvironmentVariable("SOMORA_SCREEN_TEST") != "1") Skip = "Uses the desktop; SOMORA_SCREEN_TEST=1 runs it";
        else if (WindowsScreenTests.CuaProgram is null) Skip = "No cua-driver.exe in Tools; build the app first";
        Timeout = 120_000;
    }
}

/// <summary>A folder of its own per test, under its real path.</summary>
public sealed class TestFolder : IDisposable
{
    public string Path { get; } = Directory.CreateTempSubdirectory("somora-core-").FullName;

    public string this[string name] => System.IO.Path.Combine(Path, name);

    public void Dispose()
    {
        try { Directory.Delete(Path, recursive: true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
}

/// <summary>Collects what is sent.</summary>
internal sealed class Sink
{
    private readonly ConcurrentDictionary<byte, MemoryStream> parts = new();
    /// <summary>The code of a failure, else the kind of answer.</summary>
    public ConcurrentDictionary<uint, string> Answers { get; } = new();
    /// <summary>Whole, as they were sent.</summary>
    public ConcurrentQueue<string> Texts { get; } = new();
    public ConcurrentQueue<DeviceDeed> Deeds { get; } = new();

    public Task Add(byte channel, ReadOnlyMemory<byte> data)
    {
        var part = parts.GetOrAdd(channel, _ => new MemoryStream());
        lock (part) part.Write(data.Span);
        return Task.CompletedTask;
    }

    public Task Take(DeviceHost.Message message)
    {
        if (message is DeviceHost.Message.Data(var frame)) return DeviceProtocol.Parse(frame) is var (_, channel, data) ? Add(channel, data) : Task.CompletedTask;
        var text = ((DeviceHost.Message.Text)message).Json;
        using var answer = JsonDocument.Parse(text);
        var body = answer.RootElement;
        Texts.Enqueue(text);
        Answers[body.GetProperty("id").GetUInt32()] = (body.TryGetProperty("code", out var code) ? code : body.GetProperty("t")).GetString()!;
        return Task.CompletedTask;
    }

    public byte[] Bytes(byte channel)
    {
        if (!parts.TryGetValue(channel, out var part)) return [];
        lock (part) return part.ToArray();
    }

    public bool IsEmpty => parts.IsEmpty;
    public string Text(byte channel) => Encoding.UTF8.GetString(Bytes(channel));
    public string? Code(uint id) => Answers.GetValueOrDefault(id);
    public IEnumerable<DeviceDeed> Ended => Deeds.Where(d => d.Outcome is not null);
}

internal static class Wait
{
    public static async Task<bool> Until(Func<bool> condition, double seconds = 10)
    {
        var clock = Stopwatch.StartNew();
        while (clock.Elapsed.TotalSeconds < seconds)
        {
            if (condition()) return true;
            await Task.Delay(10);
        }
        return condition();
    }
}

/// <summary>One thread with a queue, as an app's windows have it.</summary>
internal sealed class OneThread : SynchronizationContext
{
    private readonly BlockingCollection<(SendOrPostCallback Work, object? State)> queue = [];

    public override void Post(SendOrPostCallback d, object? state) => queue.Add((d, state));

    public static Task<T> Run<T>(Func<Task<T>> work) => Task.Factory.StartNew(() =>
    {
        var context = new OneThread();
        SetSynchronizationContext(context);
        var result = work();
        result.ContinueWith(_ => context.Post(_ => { }, null), TaskScheduler.Default);
        while (!result.IsCompleted)
        {
            var (next, state) = context.queue.Take();
            next(state);
        }
        return result.GetAwaiter().GetResult();
    }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    public static Task Run(Func<Task> work) => Run(async () =>
    {
        await work();
        return true;
    });
}
