using System.Diagnostics;
using System.Text;

namespace Somora.Core.Tests;

[Collection(OneAtATime.Name)]
public sealed class DeviceCommands : IDisposable
{
    private readonly TestFolder root = new();
    public void Dispose() => root.Dispose();

    private async Task<(DeviceCommand.Result Result, string Out, string Errors)> Run(string command, TerminalSize? terminal = null, long? timeout = null, long? maxOutput = null)
    {
        var sink = new Sink();
        var result = await new DeviceCommand("/bin/sh", ["-c", command], root.Path, terminal, timeout, maxOutput).Run(sink.Add);
        return (result, sink.Text(1), sink.Text(2));
    }

    [DeviceFact]
    public async Task ResultAndOutput()
    {
        Assert.Equal((new DeviceCommand.Result(3), root.Path + "\n", "bad\n"), await Run("pwd; echo bad >&2; exit 3"));
        Assert.Equal(new DeviceCommand.Result(Signal: "TERM"), (await Run("kill -TERM $$")).Result);
        // No terminal, no open input: a command that reads does not wait.
        Assert.Equal("none\n", (await Run("cat; test -t 0 || echo none")).Out);
    }

    [DeviceFact]
    public async Task LargeOutput()
    {
        var (result, all, _) = await Run("head -c 3000000 /dev/zero | tr '\\0' x");
        Assert.Equal((0, 3_000_000), (result.Code, all.Length));
        var (cut, some, _) = await Run("head -c 3000000 /dev/zero | tr '\\0' x; exit 5", maxOutput: 100_000);
        Assert.Equal((true, 5, 100_000), (cut.Truncated, cut.Code, some.Length));
    }

    [DeviceFact]
    public async Task TimeLimitReachesEverything()
    {
        var clock = Stopwatch.StartNew();
        var (result, all, _) = await Run($"echo begun; (sleep 1; touch {root["late"]}) & sleep 30", timeout: 300);
        Assert.Equal(("timeout", null, "begun\n"), (result.Ended, result.Code, all));
        Assert.InRange(clock.Elapsed.TotalSeconds, 0.29, 2);
        await Task.Delay(1200);
        Assert.False(File.Exists(root["late"]));
    }

    [DeviceFact]
    public async Task LeftInTheBackground()
    {
        var clock = Stopwatch.StartNew();
        var (result, all, _) = await Run("sleep 6 & echo done");
        Assert.Equal((new DeviceCommand.Result(0, Ended: "held-open"), "done\n"), (result, all));
        Assert.InRange(clock.Elapsed.TotalSeconds, 2.5, 5);
    }

    [DeviceFact]
    public async Task Stopping()
    {
        // Deaf to the polite way.
        var command = new DeviceCommand("/bin/sh", ["-c", $"trap '' TERM; sleep 2; sleep 2; touch {root["mark"]}"], "/");
        var result = command.Run((_, _) => Task.CompletedTask);
        await Task.Delay(200);
        var clock = Stopwatch.StartNew();
        command.Stop();
        Assert.Equal("KILL", (await result).Signal);
        Assert.InRange(clock.Elapsed.TotalSeconds, 0, 2);
        await Task.Delay(4000);
        Assert.False(File.Exists(root["mark"]));
        var early = new DeviceCommand("/bin/sh", ["-c", $"touch {root["mark"]}"], "/");
        early.Stop();
        Assert.Equal("stopped", (await Assert.ThrowsAsync<DeviceFailure>(() => early.Run((_, _) => Task.CompletedTask))).Code);
    }

    [DeviceFact]
    public async Task Missing()
    {
        Assert.Equal("ENOENT", (await Assert.ThrowsAsync<DeviceFailure>(() => new DeviceCommand("/bin/none", [], "/").Run((_, _) => Task.CompletedTask))).Code);
        var failure = await Assert.ThrowsAsync<DeviceFailure>(() => new DeviceCommand("/bin/sh", [], "/none").Run((_, _) => Task.CompletedTask));
        Assert.Equal(("ENOENT", "No such folder: /none"), (failure.Code, failure.Message));
    }

    [DeviceFact]
    public async Task InATerminal()
    {
        var (result, all, _) = await Run("test -t 0 && test -t 1 && stty size; tty; ps -o tty= -p $$", new TerminalSize(91, 33));
        var lines = all.Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal((0, 3, "33 91"), (result.Code, lines.Length, lines[0]));
        // Its own terminal, which Ctrl-C needs.
        Assert.Equal(lines[1], "/dev/" + lines[2].Trim());
    }

    [DeviceFact]
    public async Task Resizing()
    {
        var sink = new Sink();
        var command = new DeviceCommand("/bin/sh", ["-c", "echo ready; read a; stty size"], "/", new TerminalSize(80, 24));
        var result = command.Run(sink.Add);
        Assert.True(await Wait.Until(() => sink.Text(1).Contains("ready")));
        command.Resize(new TerminalSize(100, 40));
        command.Write("\r"u8.ToArray());
        await result;
        Assert.Contains("40 100", sink.Text(1));
        // Over: nothing to size or type into any more.
        command.Resize(new TerminalSize(1, 1));
        command.Write("x"u8.ToArray());
    }

    /// <summary>All of it arrives, however slowly it is taken away.</summary>
    [DeviceFact]
    public async Task SlowLine()
    {
        var sink = new Sink();
        var result = await DeviceCommand.InShell("head -c 130000 /dev/zero", "/").Run(async (channel, data) =>
        {
            await Task.Delay(2500);
            await sink.Add(channel, data);
        });
        Assert.Equal((0, null), (result.Code, result.Ended));
        Assert.Equal(130_000, sink.Bytes(1).Length);
    }

    [DeviceFact]
    public async Task Typing()
    {
        var sink = new Sink();
        var command = new DeviceCommand("/bin/cat", [], "/", new TerminalSize(80, 24));
        var result = command.Run(sink.Add);
        command.Write("hello\r"u8.ToArray());
        Assert.True(await Wait.Until(() => sink.Text(1).Contains("hello\r\nhello")));
        command.Write(new byte[] { 3 });
        Assert.Equal("INT", (await result).Signal);
    }

    [DeviceFact]
    public async Task ManyAtOnce()
    {
        static int Open() => Directory.GetFileSystemEntries("/proc/self/fd").Length;
        await Run("true");
        var before = Open();
        var all = await Task.WhenAll(Enumerable.Range(0, 60).Select(async n =>
        {
            var (r, text, _) = await Run($"sleep 0.0{n % 10}; echo {n}");
            return r.Code == 0 && text == $"{n}\n";
        }));
        Assert.All(all, Assert.True);
        Assert.True(await Wait.Until(() => Open() <= before + 5), $"{before} before, {Open()} after");
    }

    /// <summary>Also those of a terminal nobody reads to its end.</summary>
    [DeviceFact]
    public async Task NothingStaysOpen()
    {
        static int Open() => Directory.GetFileSystemEntries("/proc/self/fd").Length;
        await Run("true");
        var before = Open();
        for (var n = 0; n < 10; n++)
        {
            var command = new DeviceCommand("/bin/sh", ["-c", "sleep 30"], "/", new TerminalSize(80, 24), timeout: 50);
            command.Write("typed"u8.ToArray());
            await command.Run((_, _) => Task.CompletedTask);
        }
        Assert.True(await Wait.Until(() => Open() <= before + 5), $"{before} before, {Open()} after");
    }

    [Fact]
    public void Surroundings()
    {
        var plain = DeviceCommand.Environment(terminal: false);
        Assert.DoesNotContain("TERM", plain.Keys);
        Assert.Equal("xterm-256color", DeviceCommand.Environment(terminal: true)["TERM"]);
        Assert.Contains(OperatingSystem.IsWindows() ? "USERPROFILE" : "HOME", plain.Keys);
        Assert.Equal("en_US.UTF-8", plain["LANG"]);
        Assert.DoesNotContain(plain.Keys, k => k.StartsWith("LC_", StringComparison.Ordinal));
    }
}

[Collection(OneAtATime.Name)]
public sealed class DeviceBackground : IDisposable
{
    private readonly TestFolder root = new();
    private readonly DeviceJobs jobs;

    public DeviceBackground() => jobs = new DeviceJobs(root["somora jobs/records"], root["somora jobs/out"]);
    public void Dispose()
    {
        foreach (var record in jobs.Running()) jobs.Signal(record.Id, "KILL");
        root.Dispose();
    }

    private DeviceJobs.Started Start(string id, string command, string? folder = null) => jobs.Start(id, command, folder, "ada", "main");

    private async Task<(string Out, string Errors, bool IsCut)> Text(string id, long most = 1000)
    {
        var sink = new Sink();
        var tail = await jobs.Tail(id, most, sink.Add);
        return (sink.Text(1), sink.Text(2), tail.Truncated);
    }

    private static string? Code(Action work)
    {
        try { work(); } catch (DeviceFailure e) { return e.Code; }
        return null;
    }

    [DeviceFact]
    public async Task FromStartToEnd()
    {
        var made = Start("job_1", "pwd; echo \"it's\" >&2; until test -e go; do sleep 0.05; done; exit 7", root.Path);
        Assert.True(made.Pid > 0);
        Assert.EndsWith("/job_1.out", made.OutFile);
        Assert.Equal(new DeviceJobs.State(true, null), jobs.StateOf("job_1"));
        Assert.True(await Wait.Until(() => File.ReadAllText(made.ErrFile) == "it's\n"));
        Assert.Equal((root.Path + "\n", "it's\n", false), await Text("job_1"));
        var running = Assert.Single(jobs.Running());
        Assert.Equal((jobs.Command("job_1"), "ada"), (running.Command, running.Agent));
        File.WriteAllText(root["go"], "");
        Assert.True(await Wait.Until(() => jobs.StateOf("job_1") == new DeviceJobs.State(false, 7)));
        Assert.True(await Wait.Until(() => jobs.Running().Count == 0));
        // Put aside, and still known.
        Assert.True(File.Exists(Path.Combine(jobs.Records, "Ended", "job_1.json")));
        Assert.Equal(7, jobs.StateOf("job_1").ExitCode);
        File.SetLastWriteTimeUtc(Path.Combine(jobs.Records, "job_1.exit"), DateTime.UtcNow.AddSeconds(-90));
        var report = jobs.ReportOf("job_1");
        Assert.Equal(7, report.ExitCode);
        Assert.InRange(report.EndedAgoMs!.Value, 90_000, 120_000);
        Assert.False(jobs.Signal("job_1", "TERM"));
        if (!OperatingSystem.IsWindows()) Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(made.OutFile));
    }

    [DeviceFact]
    public async Task StoppingReachesEverything()
    {
        Start("a", $"(sleep 1; touch {root["late"]}) & sleep 30");
        await Task.Delay(400);
        Assert.True(jobs.Signal("a", "TERM"));
        Assert.True(await Wait.Until(() => jobs.StateOf("a") == new DeviceJobs.State(false, 143), 2));
        // One that cleans up first is waited for, and ends as it says.
        Start("b", "/bin/sh -c 'trap \"sleep 0.5; echo clean; exit 3\" TERM; while :; do sleep 0.1; done'");
        await Task.Delay(400);
        Assert.True(jobs.Signal("b", "TERM"));
        Assert.True(jobs.StateOf("b").Alive);
        Assert.True(await Wait.Until(() => jobs.StateOf("b") == new DeviceJobs.State(false, 3), 3));
        Assert.Equal("clean\n", (await Text("b")).Out);
        // Killed outright, it leaves no word.
        Start("c", "sleep 30");
        Assert.True(jobs.Signal("c", "KILL"));
        Assert.True(await Wait.Until(() => jobs.StateOf("c") == new DeviceJobs.State(false, null), 2));
        await Task.Delay(1000);
        Assert.False(File.Exists(root["late"]));
    }

    [DeviceFact]
    public async Task StoppedByThePerson()
    {
        // Its agent can read it.
        var made = Start("d", "echo one >&2; sleep 30");
        Assert.True(await Wait.Until(() => File.ReadAllText(made.ErrFile) == "one\n"));
        await jobs.StopForPerson("d");
        Assert.True(await Wait.Until(() => !jobs.StateOf("d").Alive, 2));
        Assert.Contains("The person at this Mac stopped this command.", (await Text("d")).Errors);
        // Something it started is deaf to that and outlives it: still shown,
        // and gone in the end.
        Start("e", $"/bin/sh -c 'trap \"\" TERM; touch {root["ready"]}; while :; do sleep 0.1; done' & sleep 30");
        Assert.True(await Wait.Until(() => File.Exists(root["ready"])));
        Assert.True(jobs.Signal("e", "TERM"));
        Assert.True(await Wait.Until(() => !jobs.StateOf("e").Alive, 2));
        Assert.Equal(["e"], jobs.Running().Select(r => r.Id));
        await jobs.StopForPerson("e", TimeSpan.FromSeconds(0.5));
        Assert.True(await Wait.Until(() => jobs.Running().Count == 0, 2));
    }

    [DeviceFact]
    public async Task Outputs()
    {
        Start("big", "head -c 300000 /dev/zero | tr '\\0' x; echo end");
        Assert.True(await Wait.Until(() => jobs.StateOf("big").ExitCode == 0));
        var (all, errors, isCut) = await Text("big", 100_000);
        Assert.Equal((100_000, "", true), (all.Length, errors, isCut));
        Assert.EndsWith("xend\n", all);
    }

    [DeviceFact]
    public async Task Problems()
    {
        await Task.Yield();
        Assert.Equal("no-job", Code(() => jobs.StateOf("none")));
        Assert.Equal("no-job", Code(() => jobs.StateOf("../x")));
        foreach (var name in new[] { "../x", "", "x\n", new string('x', 81) }) Assert.Equal("bad-request", Code(() => Start(name, "true")));
        Assert.Equal("ENOENT", Code(() => Start("x", "true", "/none")));
        Start("once", "true");
        Assert.Equal("bad-request", Code(() => Start("once", "true")));
        // Also when its output was removed.
        foreach (var end in new[] { "out", "err" }) File.Delete(Path.Combine(jobs.Output, $"once.{end}"));
        Assert.Equal("bad-request", Code(() => Start("once", "true")));
        // Not allowed any more at the last moment: nothing has begun.
        Assert.Equal("stopped", Code(() => jobs.Start("late", $"touch {root["mark"]}", null, "ada", null, () => throw new DeviceFailure("stopped"))));
        Assert.Equal("no-job", Code(() => jobs.StateOf("late")));
        Assert.False(File.Exists(root["mark"]));
        Assert.Equal("bad-request", Code(() => jobs.Signal("once", "STOP")));
    }

    /// <summary>A number that has gone to another process is not the job.</summary>
    [DeviceFact]
    public async Task AnotherProcess()
    {
        await Task.Yield();
        var pid = Start("old", "sleep 5").Pid;
        var file = Path.Combine(jobs.Records, "old.json");
        var text = File.ReadAllText(file);
        File.WriteAllText(file, System.Text.RegularExpressions.Regex.Replace(text, "\"born\":\\d+", "\"born\":1"));
        Assert.Equal(new DeviceJobs.State(false, null), jobs.StateOf("old"));
        Assert.False(jobs.Signal("old", "KILL"));
        Assert.True(Directory.Exists($"/proc/{pid}"));
        File.WriteAllText(file, text);
        Assert.True(jobs.Signal("old", "KILL"));
    }
}
