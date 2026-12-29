using System.Diagnostics;
using System.Text;
using Somora.Core.Platform;

namespace Somora.Core.Tests;

/// <summary>Files, commands and background commands on Windows itself.</summary>
[Collection(OneAtATime.Name)]
public sealed class WindowsDevice : IDisposable
{
    private readonly TestFolder folder = new();
    /// <summary>The folder for temporary files may be written with a short name.</summary>
    private string Root => DeviceFiles.Resolve(folder.Path);

    public void Dispose() => folder.Dispose();

    private static string Code(Action work) => Assert.Throws<DeviceFailure>(work).Code;
    private static void Write(string path, string text, string mode = "create", long? permissions = null) => DeviceFiles.Write(path, Encoding.UTF8.GetBytes(text), mode, permissions);

    private static async Task<(DeviceCommand.Result Result, string Output, string Errors)> Run(string command, TerminalSize? terminal = null, long? timeout = null, Action<DeviceCommand>? then = null)
    {
        var sink = new Sink();
        var running = DeviceCommand.InShell(command, DeviceInfo.HomeFolder, terminal, timeout);
        var end = running.Run(sink.Add);
        then?.Invoke(running);
        var result = await end.WaitAsync(TimeSpan.FromSeconds(60));
        return (result, sink.Text(DeviceProtocol.Channel.Output), sink.Text(DeviceProtocol.Channel.Errors));
    }

    [WindowsFact]
    public void Files()
    {
        var path = Path.Combine(Root, "a.txt");
        Write(path, "one");
        Assert.Equal("EEXIST", Code(() => Write(path, "two")));
        Write(path, "+", "append");
        Assert.Equal("one+", File.ReadAllText(path));
        Write(path, "three", "replace", Convert.ToInt64("444", 8));
        Assert.Equal("three", File.ReadAllText(path));
        Assert.True(File.GetAttributes(path).HasFlag(FileAttributes.ReadOnly));
        // Also one that is read-only, and only that is left in the folder.
        Write(path, "four", "replace", Convert.ToInt64("666", 8));
        Assert.Equal("four", File.ReadAllText(path));
        Assert.Equal([path], Directory.GetFiles(Root));
        Assert.Equal(4, DeviceFiles.About(path).Size);

        // As the server writes a path.
        Assert.Equal(path, DeviceFiles.Resolve(Root + "/A.TXT"));
        Assert.Equal("ENOENT", Code(() => DeviceFiles.About(Path.Combine(Root, "none"))));
        Assert.Equal("ENOTDIR", Code(() => DeviceFiles.List(path)));
        DeviceFiles.MakeFolder(Path.Combine(Root, "b", "c"));
        Assert.True(DeviceFiles.About(Path.Combine(Root, "b")).IsFolder);
    }

    [WindowsFact]
    public void OwnFolder()
    {
        var own = Path.Combine(Root, DeviceFiles.Own);
        Directory.CreateDirectory(own);
        File.WriteAllText(Path.Combine(own, "device.json"), "secret");
        Directory.CreateDirectory(Path.Combine(Root, "x"));
        using (var link = Process.Start(new ProcessStartInfo("cmd.exe", ["/c", "mklink", "/J", Path.Combine(Root, "link"), own]) { UseShellExecute = false, CreateNoWindow = true })!) link.WaitForExit();
        foreach (var way in new[] { @$"{DeviceFiles.Own}\device.json", @"AI.SOMORA.WINDOWS\device.json", @"link\device.json", @$"x\..\{DeviceFiles.Own}\device.json", @$"{DeviceFiles.Own}.\device.json", @$"{DeviceFiles.Own} \device.json" })
        {
            Assert.Equal("app-files", Code(() => DeviceFiles.Resolve(Path.Combine(Root, way))));
        }
        Assert.Equal("bad-path", Code(() => DeviceFiles.Resolve(@"\\?\" + Path.Combine(own, "device.json"))));
        Assert.Equal("bad-path", Code(() => DeviceFiles.Resolve(own + @"::$INDEX_ALLOCATION\device.json")));
        Assert.Equal("app-files", Code(() => Write(Path.Combine(own, "new"), "x")));
    }

    [WindowsFact]
    public async Task Commands()
    {
        var (result, output, errors) = await Run("Write-Output 'grün €'; [Console]::Error.WriteLine('bad'); exit 3");
        Assert.Equal((3, null, "grün €", "bad"), (result.Code, result.Ended, output.Trim(), errors.Trim()));
        Assert.Equal(0, (await Run("Get-Date # now")).Result.Code);
        Assert.Equal(5, (await Run("cmd /c exit 5")).Result.Code);
        Assert.Equal(1, (await Run("Get-Item C:\\nothing\\here")).Result.Code);
        Assert.Equal("a \"b\" \\", (await Run("Write-Output 'a \"b\" \\'")).Output.Trim());
        var missing = new DeviceCommand(folder["none.exe"], [], Root);
        Assert.Equal("ENOENT", (await Assert.ThrowsAsync<DeviceFailure>(() => missing.Run((_, _) => Task.CompletedTask))).Code);
    }

    [WindowsFact]
    public async Task EndingCommands()
    {
        var clock = Stopwatch.StartNew();
        var (late, _, _) = await Run("cmd /c ping -n 60 127.0.0.1", timeout: 3000);
        Assert.Equal("timeout", late.Ended);
        var (stopped, _, _) = await Run("Start-Sleep 60", then: c => _ = Task.Delay(2000).ContinueWith(_ => c.Stop(), TaskScheduler.Default));
        Assert.NotEqual(0, stopped.Code);
        Assert.True(clock.Elapsed < TimeSpan.FromSeconds(30));
    }

    [WindowsFact]
    public async Task InATerminal()
    {
        var (result, output, _) = await Run("Write-Output \"w$([Console]::WindowWidth)\"; $x = Read-Host; Write-Output \"got-$x\"; exit 4", new TerminalSize(91, 30), then: c => c.Write("hi\r"u8.ToArray()));
        Assert.Equal(4, result.Code);
        Assert.Contains("w91", output);
        Assert.Contains("got-hi", output);
    }

    /// <summary>As DeviceJobs reads it: the command's shell may still hold the file a moment
    /// after its exit code is there.</summary>
    private static string Shared(string path)
    {
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var reader = new StreamReader(file);
        return reader.ReadToEnd();
    }

    [WindowsFact]
    public async Task InTheBackground()
    {
        var jobs = new DeviceJobs(folder["records"], folder["output"]);
        jobs.Start("a", "Write-Output 'grün'; exit 6", null, "ada", null);
        Assert.True(await Wait.Until(() => jobs.StateOf("a").ExitCode == 6, 30));
        Assert.Contains("grün", Shared(Path.Combine(folder["output"], "a.out")));
        Assert.True(await Wait.Until(() => jobs.Running().Count == 0));

        jobs.Start("b", "Start-Process -NoNewWindow ping '-n 60 127.0.0.1'; Start-Sleep 60", null, "ada", null);
        Assert.Equal("b", Assert.Single(jobs.Running()).Id);
        Assert.True(await Wait.Until(() => new FileInfo(Path.Combine(folder["output"], "b.out")).Length > 0, 30));
        await jobs.StopForPerson("b");
        Assert.True(await Wait.Until(() => jobs.Running().Count == 0));
        Assert.Contains("The person at this PC stopped this command.", Shared(Path.Combine(folder["output"], "b.err")));
        Assert.False(jobs.Signal("b", "TERM"));
    }

    [WindowsFact]
    public void ThisMachine()
    {
        var number = DevicePlatform.Current.Machine.HardwareNumber;
        Assert.False(string.IsNullOrWhiteSpace(number));
        Assert.Equal(number, DevicePlatform.Current.Machine.HardwareNumber);
    }
}
