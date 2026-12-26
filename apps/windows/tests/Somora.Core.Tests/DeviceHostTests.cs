using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;

namespace Somora.Core.Tests;

internal sealed class FakeScreen(bool isSlow = false, bool stopsSlowly = false) : IScreenAccess
{
    public ConcurrentQueue<string> Asked { get; } = new();

    public Task<IReadOnlyList<ScreenWindow>> Windows(string? app, CancellationToken stopped)
    {
        Asked.Enqueue("windows");
        return Task.FromResult<IReadOnlyList<ScreenWindow>>([new ScreenWindow(41, "Forms", "New Entry", true, true)]);
    }

    public async Task<(ScreenLook, byte[]?)> Look(long window, string? find, bool picture, long maxEdge, string who, CancellationToken stopped)
    {
        Asked.Enqueue($"look {window} {maxEdge} {who}");
        // Deaf to cancelling, as a look already on its way would be.
        if (isSlow) await Task.Delay(500, CancellationToken.None);
        return (new ScreenLook { Window = new(window, "Forms", "New Entry"), Look = 1, Elements = [], Total = 0, Truncated = false, Picture = new(4, 3) }, new byte[150_000]);
    }

    public Task<ScreenOpened> Open(string? app, string? file, string? url, ScreenWho who, CancellationToken stopped)
    {
        Asked.Enqueue($"open {app} {who.Turn ?? "-"}");
        return Task.FromResult(new ScreenOpened("done", app ?? "", []));
    }

    public Task<(ScreenActed, byte[]?)> Act(ScreenAct act, ScreenWho who, CancellationToken stopped)
    {
        Asked.Enqueue($"act {act.Verb} {act.Element} {who.Turn ?? "-"}");
        if (who.Turn is null) throw new DeviceFailure("no-turn");
        return Task.FromResult<(ScreenActed, byte[]?)>((new ScreenActed { Outcome = "sent", Arrived = act.Text?.Length - 2, Of = act.Text?.Length, Front = act.Front, App = "Forms" }, null));
    }

    public Task<bool> Release(ScreenWho who, bool ended)
    {
        Asked.Enqueue($"release {who.Turn ?? "-"}");
        return Task.FromResult(who.Turn is not null);
    }

    public async Task Stop()
    {
        if (stopsSlowly) await Task.Delay(300);
        Asked.Enqueue("stop");
    }

    public Task EndControl()
    {
        Asked.Enqueue("end");
        return Task.CompletedTask;
    }
}

[Collection(OneAtATime.Name)]
public sealed class DeviceHosting : IDisposable
{
    private readonly TestFolder root = new();
    private readonly DeviceJobs jobs;
    private readonly Sink sink = new();

    public DeviceHosting() => jobs = new DeviceJobs(root["somora jobs/records"], root["somora jobs/out"]);
    public void Dispose() => root.Dispose();

    private DeviceHost Host(Allows allows, Sink? to = null, bool isPaused = false, bool screen = false, IScreenAccess? display = null, string searcher = "/usr/bin/true")
    {
        to ??= sink;
        return new DeviceHost(allows, isPaused, searcher, jobs, to.Take, to.Deeds.Enqueue, screen, display);
    }

    private static Task Ask(DeviceHost host, uint id, string rest) => host.Receive(ServerMessage.Parse($$"""{"t":"open","id":{{id}},"agent":"ada","session":"main",{{rest}}}"""));
    private static string Json(string text) => JsonSerializer.Serialize(text);

    [DeviceFact]
    public async Task Levels()
    {
        File.WriteAllText(root["a"], "text");
        var mark = root["ran"];
        string[] ops = ["\"op\":\"info\"", $"\"op\":\"read\",\"path\":{Json(root["a"])}", $"\"op\":\"mkdir\",\"path\":{Json(root["new"])}", $"\"op\":\"run\",\"command\":{Json($"touch {mark}")}", $"\"op\":\"job-start\",\"job\":\"j\",\"command\":{Json($"touch {mark}")}"];
        foreach (var (allows, isPaused, codes) in new (Allows, bool, string[])[]
        {
            (Allows.Nothing, false, ["done", "nothing-allowed", "nothing-allowed", "nothing-allowed", "nothing-allowed"]),
            (Allows.FilesAndCommands, true, ["done", "paused", "paused", "paused", "paused"]),
            (Allows.Files, false, ["done", "done", "done", "files-only", "files-only"]),
            (Allows.FilesAndCommands, false, ["done", "done", "done", "done", "done"]),
        })
        {
            var to = new Sink();
            var host = Host(allows, to, isPaused);
            Assert.False(File.Exists(mark));
            for (var n = 0; n < ops.Length; n++) await Ask(host, (uint)n + 1, ops[n]);
            Assert.True(await Wait.Until(() => to.Answers.Count == 5));
            Assert.Equal(codes, Enumerable.Range(1, 5).Select(n => to.Code((uint)n)));
            Assert.Equal(4, to.Ended.Count());
        }
        Assert.True(await Wait.Until(() => File.Exists(mark)));
    }

    /// <summary>What the server reads (src/machines/client.ts), word for word.</summary>
    [DeviceFact]
    public async Task Answers()
    {
        var host = Host(Allows.FilesAndCommands);
        async Task<string> Answer(string rest)
        {
            sink.Texts.Clear();
            await Ask(host, 9, rest);
            Assert.True(await Wait.Until(() => !sink.Texts.IsEmpty));
            using var answer = JsonDocument.Parse(sink.Texts.Single());
            return string.Join(' ', answer.RootElement.EnumerateObject().Where(p => p.Name != "id").OrderByDescending(p => p.Name == "t").Select(p => $"{p.Name}={p.Value.GetRawText()}"));
        }
        File.WriteAllText(root["a"], "12345");
        Assert.Matches("""^t="done" result=\{"size":5,"mtime":\d+,"mode":33\d+\}$""", await Answer($"\"op\":\"stat\",\"path\":{Json(root["a"])}"));
        Assert.Matches("""^t="done" result=\[\{"name":"a","size":5,"mtime":\d+,"mode":\d+\}\]$""", await Answer($"\"op\":\"list\",\"path\":{Json(root.Path)}"));
        Assert.Equal($"t=\"done\" result={Json(root["a"])}", await Answer($"\"op\":\"realpath\",\"path\":{Json(root["a"])}"));
        Assert.Equal("t=\"done\" result=true", await Answer($"\"op\":\"mkdir\",\"path\":{Json(root["b"])}"));
        Assert.Equal("t=\"done\" result={\"code\":3,\"truncated\":false}", await Answer("\"op\":\"run\",\"command\":\"exit 3\""));
        Assert.Equal("t=\"done\" result={\"signal\":\"KILL\",\"truncated\":false}", await Answer("\"op\":\"run\",\"command\":\"kill -KILL $$\""));
        Assert.Equal($"t=\"fail\" code=\"ENOENT\" message=\"No such file or directory: {root["x"]}\"", await Answer($"\"op\":\"stat\",\"path\":{Json(root["x"])}"));
        Assert.Equal("t=\"fail\" code=\"no-job\" message=\"No such background command.\"", await Answer("\"op\":\"job-status\",\"job\":\"x\""));
        Assert.Equal("t=\"fail\" code=\"bad-request\" message=\"No command was given.\"", await Answer("\"op\":\"run\""));
        Assert.Equal("t=\"fail\" code=\"unknown-operation\" message=\"This version of the somora app does not know 'new'.\"", await Answer("\"op\":\"new\""));
        Assert.Matches("""^t="done" result=\{"home":".+","user":".+","host":".+","os":"Linux .+","uptime":"up .+"\}$""", await Answer("\"op\":\"info\""));
        Assert.Matches("""^t="done" result=\{"pid":\d+,"outFile":".+/j\.out","errFile":".+/j\.err"\}$""", await Answer("\"op\":\"job-start\",\"job\":\"j\",\"command\":\"exit 4\""));
        Assert.True(await Wait.Until(() => jobs.StateOf("j").ExitCode == 4));
        Assert.Matches("""^t="done" result=\{"alive":false,"exit_code":4,"endedAgoMs":\d+\}$""", await Answer("\"op\":\"job-status\",\"job\":\"j\""));
        Assert.Equal("t=\"done\" result={\"delivered\":false}", await Answer("\"op\":\"job-kill\",\"job\":\"j\",\"signal\":\"TERM\""));
    }

    /// <summary>Allowed or not, without anything that sees the screen it is refused as on
    /// a Mac, and the log says what was wanted.</summary>
    [DeviceFact]
    public async Task NoScreenHere()
    {
        foreach (var screen in new[] { false, true })
        {
            var to = new Sink();
            var host = Host(Allows.FilesAndCommands, to, screen: screen);
            await Ask(host, 1, "\"op\":\"screen\",\"action\":\"windows\"");
            await Ask(host, 2, "\"op\":\"screen\",\"action\":\"act\",\"verb\":\"type\",\"text\":\"secret\",\"window\":3");
            await Ask(host, 3, "\"op\":\"screen\",\"action\":\"release\"");
            Assert.True(await Wait.Until(() => to.Answers.Count == 3));
            Assert.All(to.Texts, t => Assert.Contains("\"code\":\"no-screen\",\"message\":\"\"", t));
            Assert.Equal(["all windows: refused: not the screen", "typed 6 characters in window w3: refused: not the screen"], to.Ended.Select(d => $"{d.What}: {d.Outcome}").Order());
        }
    }

    /// <summary>The screen: only on top of commands, and only when it is allowed
    /// itself; files alone allow a fixed list.</summary>
    [DeviceFact]
    public async Task ScreenLevels()
    {
        string[] ops = ["\"op\":\"screen\",\"action\":\"windows\"", "\"op\":\"screen\",\"action\":\"look\",\"window\":41,\"picture\":true,\"maxEdge\":800", "\"op\":\"something-new\""];
        foreach (var (allows, screen, isPaused, codes) in new (Allows, bool, bool, string[])[]
        {
            (Allows.Files, true, false, ["files-only", "files-only", "files-only"]),
            (Allows.FilesAndCommands, false, false, ["no-screen", "no-screen", "unknown-operation"]),
            (Allows.FilesAndCommands, true, true, ["paused", "paused", "paused"]),
            (Allows.FilesAndCommands, true, false, ["done", "done", "unknown-operation"]),
        })
        {
            var to = new Sink();
            var display = new FakeScreen();
            var host = Host(allows, to, isPaused, screen, display);
            for (var n = 0; n < ops.Length; n++) await Ask(host, (uint)n + 1, ops[n]);
            Assert.True(await Wait.Until(() => to.Answers.Count == 3));
            Assert.Equal(codes, Enumerable.Range(1, 3).Select(n => to.Code((uint)n)));
            if (codes[0] != "done")
            {
                Assert.Empty(display.Asked);
                continue;
            }
            // The picture in pieces on the output channel, the size asked for passed on.
            Assert.Equal(150_000, to.Bytes(DeviceProtocol.Channel.Output).Length);
            Assert.Equal(["look 41 800 ada\nmain", "windows"], display.Asked.Order(StringComparer.Ordinal));
            Assert.Superset(new HashSet<string?> { "1 window", "looked at Forms, with a picture" }, to.Ended.Select(d => d.Outcome).ToHashSet());
            Assert.Contains("window w41", to.Deeds.Select(d => d.What));
            Assert.Contains(to.Texts, t => t.Contains("\"picture\":{\"width\":4,\"height\":3,\"mime\":\"image/jpeg\"}"));
        }
    }

    /// <summary>Paused and allowed again at once: the look after it waits for the
    /// stop from before and is not ended by it.</summary>
    [DeviceFact]
    public async Task PauseThenAllowAgain()
    {
        var display = new FakeScreen(stopsSlowly: true);
        var host = Host(Allows.FilesAndCommands, screen: true, display: display);
        host.Set(Allows.FilesAndCommands, isPaused: true, screen: true);
        host.Set(Allows.FilesAndCommands, isPaused: false, screen: true);
        await Ask(host, 1, "\"op\":\"screen\",\"action\":\"look\",\"window\":41");
        Assert.True(await Wait.Until(() => sink.Code(1) == "done"));
        Assert.Equal(["stop", "look 41 0 ada\nmain"], display.Asked);
    }

    /// <summary>A stopped look whose number comes again sends nothing under it.</summary>
    [DeviceFact]
    public async Task NumberUsedAgain()
    {
        var host = Host(Allows.FilesAndCommands, screen: true, display: new FakeScreen(isSlow: true));
        await Ask(host, 15, "\"op\":\"screen\",\"action\":\"look\",\"window\":41");
        await Task.Delay(100);
        await host.Receive(new ServerMessage.Cancel(15));
        // The new one under the same number stays open while the old look ends.
        await Ask(host, 15, $"\"op\":\"write\",\"mode\":\"create\",\"path\":{Json(root["b"])}");
        await Task.Delay(700);
        Assert.True(sink.IsEmpty, "no picture under the new number");
        Assert.Empty(sink.Answers);
        await host.Receive(new ServerMessage.End(15));
        Assert.True(await Wait.Until(() => sink.Code(15) == "done"));
        Assert.Single(sink.Texts);
        Assert.True(File.Exists(root["b"]));
    }

    /// <summary>Taking the screen away stops it and what is looked at right now.</summary>
    [DeviceFact]
    public async Task ScreenTakenAway()
    {
        var display = new FakeScreen(isSlow: true);
        var host = Host(Allows.FilesAndCommands, screen: true, display: display);
        await Ask(host, 1, "\"op\":\"screen\",\"action\":\"look\",\"window\":41");
        await Task.Delay(100);
        host.Set(Allows.FilesAndCommands, isPaused: false, screen: false);
        Assert.True(await Wait.Until(() => sink.Code(1) == "stopped" && display.Asked.Contains("stop"), 1));
        await Task.Delay(600);
        Assert.True(sink.IsEmpty, "nothing comes after the stop");
    }

    [Fact]
    public void WordsForHands()
    {
        var acted = new ScreenActed { Outcome = "sent", App = "TextEdit", Front = true, Arrived = 12, Of = 40 };
        Assert.Equal("sent in TextEdit: 12 of 40 characters arrived, in front", DeviceHost.AboutActed(acted));
        Assert.Equal("sent in TextEdit: the field took no focus, 12 of 40 characters arrived, in front", DeviceHost.AboutActed(acted with { Why = "no-focus" }));
        Assert.Equal("done in TextEdit, the window closed", DeviceHost.AboutActed(acted with { Outcome = "done", Why = "x", Arrived = 40, Closed = true, Front = false }));
    }

    [DeviceFact]
    public async Task PauseInTheMiddle()
    {
        var mark = root["late"];
        var host = Host(Allows.FilesAndCommands);
        await Ask(host, 1, $"\"op\":\"run\",\"command\":{Json($"sleep 1; touch {mark}")}");
        // A file whose content is still on its way.
        await Ask(host, 2, $"\"op\":\"write\",\"mode\":\"create\",\"path\":{Json(mark)}");
        await Task.Delay(300);
        host.Set(Allows.FilesAndCommands, isPaused: true);
        Assert.True(await Wait.Until(() => sink.Code(1) == "stopped" && sink.Code(2) == "stopped", 1));
        await host.Receive(new ServerMessage.End(2));
        await Task.Delay(1300);
        Assert.False(File.Exists(mark));
        Assert.Equal(2, sink.Texts.Count);
    }

    /// <summary>Every command stops at once, also when the line takes nothing.</summary>
    [DeviceFact]
    public async Task PauseOnABlockedLine()
    {
        var host = new DeviceHost(Allows.FilesAndCommands, false, "/usr/bin/true", jobs, _ => Task.Delay(20_000), sink.Deeds.Enqueue);
        for (uint n = 1; n <= 5; n++) await Ask(host, n, $"\"op\":\"run\",\"command\":{Json($"echo out; sleep 1; touch {root[n.ToString()]}")}");
        await Task.Delay(300);
        var clock = Stopwatch.StartNew();
        host.Set(Allows.FilesAndCommands, isPaused: true);
        Assert.InRange(clock.Elapsed.TotalSeconds, 0, 0.5);
        await Task.Delay(1300);
        Assert.Empty(Directory.GetFileSystemEntries(root.Path));
        Assert.Equal(5, sink.Deeds.Count(d => d.Outcome == "stopped by you"));
    }

    /// <summary>A background command goes on when the line ends or access is paused.</summary>
    [DeviceFact]
    public async Task BackgroundGoesOn()
    {
        var first = Host(Allows.FilesAndCommands);
        await Ask(first, 1, $"\"op\":\"job-start\",\"job\":\"j\",\"cwd\":{Json(root.Path)},\"command\":\"sleep 0.8; echo out; touch late\"");
        Assert.True(await Wait.Until(() => sink.Code(1) == "done"));
        first.Set(Allows.FilesAndCommands, isPaused: true);
        await Ask(first, 2, "\"op\":\"job-log\",\"job\":\"j\",\"maxOutput\":100");
        Assert.True(await Wait.Until(() => sink.Code(2) == "paused"));
        first.Close();
        var second = Host(Allows.FilesAndCommands);
        Assert.True(await Wait.Until(() => File.Exists(root["late"])));
        await Ask(second, 3, "\"op\":\"job-log\",\"job\":\"j\",\"maxOutput\":100");
        Assert.True(await Wait.Until(() => sink.Code(3) == "done"));
        Assert.Equal("out\n", sink.Text(1));
        await Ask(second, 4, "\"op\":\"job-kill\",\"job\":\"j\",\"signal\":\"TERM\"");
        await Ask(second, 5, "\"op\":\"job-status\",\"job\":\"none\"");
        Assert.True(await Wait.Until(() => sink.Answers.Count == 5));
        Assert.Equal(("done", "no-job"), (sink.Code(4), sink.Code(5)));
        // Named by what it runs, and asking how it does is no line.
        Assert.Equal(4, sink.Ended.Count());
        Assert.All(sink.Deeds, d => Assert.StartsWith("sleep 0.8", d.What));
    }

    [DeviceFact]
    public async Task TypedAtOnce()
    {
        var host = Host(Allows.FilesAndCommands);
        await Ask(host, 1, "\"op\":\"run\",\"command\":\"read a; echo got $a\",\"terminal\":{\"cols\":80,\"rows\":24}");
        await host.Receive(DeviceProtocol.Frame(1, 0, "early\r"u8));
        Assert.True(await Wait.Until(() => sink.Text(1).Contains("got early")));
    }

    [DeviceFact]
    public async Task WriteAndReadBack()
    {
        var file = root["big"];
        var content = Enumerable.Range(0, 300_000).Select(n => (byte)(n % 251)).ToArray();
        var host = Host(Allows.Files);
        await Ask(host, 5, $"\"op\":\"write\",\"mode\":\"replace\",\"path\":{Json(file)}");
        foreach (var piece in content.Chunk(65_536)) await host.Receive(DeviceProtocol.Frame(5, 0, piece));
        // Not for it: another channel, another number.
        await host.Receive(DeviceProtocol.Frame(5, 1, "x"u8));
        await host.Receive(DeviceProtocol.Frame(6, 0, "x"u8));
        Assert.False(File.Exists(file));
        await host.Receive(new ServerMessage.End(5));
        Assert.True(await Wait.Until(() => sink.Code(5) == "done"));
        await Ask(host, 6, $"\"op\":\"read\",\"path\":{Json(file)}");
        Assert.True(await Wait.Until(() => sink.Code(6) == "done"));
        Assert.Equal(content, sink.Bytes(1));
        Assert.Equal("300000 bytes", sink.Deeds.Last().Outcome);
    }

    [DeviceFact]
    public async Task TooLarge()
    {
        var host = Host(Allows.Files);
        await Ask(host, 1, $"\"op\":\"write\",\"mode\":\"create\",\"path\":{Json(root["a"])}");
        await Ask(host, 2, $"\"op\":\"write\",\"mode\":\"create\",\"path\":{Json(root["b"])}");
        var half = DeviceProtocol.Frame(1, 0, new byte[128 * 1024 * 1024]);
        await host.Receive(half);
        half[3] = 2;
        await host.Receive(half);
        Assert.Empty(sink.Answers);
        // All files on their way count together.
        await host.Receive(DeviceProtocol.Frame(2, 0, "x"u8));
        Assert.Equal("too-large", sink.Code(2));
        Assert.Null(sink.Code(1));
    }

    [DeviceFact]
    public async Task ClosedLine()
    {
        var host = Host(Allows.FilesAndCommands);
        await Ask(host, 1, $"\"op\":\"run\",\"command\":{Json($"sleep 1; touch {root["late"]}")}");
        await Task.Delay(200);
        host.Close();
        await Task.Delay(1300);
        Assert.False(File.Exists(root["late"]));
        Assert.Empty(sink.Answers);
        Assert.Equal("connection lost", sink.Deeds.Last().Outcome);
        await Ask(host, 2, "\"op\":\"info\"");
        await Task.Delay(100);
        Assert.Empty(sink.Answers);
    }

    /// <summary>With ripgrep, where there is one: what it finds comes as output, and the
    /// app's own folder is not among it.</summary>
    [DeviceFact]
    public async Task Searching()
    {
        const string rg = "/usr/bin/rg";
        if (!File.Exists(rg)) return;
        Directory.CreateDirectory(root[DeviceFiles.Own]);
        foreach (var path in new[] { "a.txt", DeviceFiles.Own + "/keys.json" }) File.WriteAllText(root[path], "needle\n");
        await Ask(Host(Allows.Files, searcher: rg), 1, $"\"op\":\"search\",\"pattern\":\"needle\",\"filesOnly\":true,\"path\":{Json(root.Path)}");
        Assert.True(await Wait.Until(() => sink.Code(1) == "done"));
        Assert.Equal(root["a.txt"] + "\n", sink.Text(1));
        Assert.Equal($"needle  in {root.Path}", sink.Deeds.Last().What);
    }
}
