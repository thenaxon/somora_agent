using System.Net.WebSockets;
using System.Text.Json;
using Somora.App;

namespace Somora.Core.Tests;

/// <summary>The app's side of agents on this PC, against a server in the test: the pairing,
/// the line and what the person sees of it.</summary>
[Collection(OneAtATime.Name)]
public class AgentsHere
{
    private const string Name = "box";

    private sealed class Scene : IDisposable
    {
        public TestFolder Folder { get; } = new();
        public SocketServer Server { get; } = new();
        public Stand Http { get; }
        public (int Status, string Body) Answer { get; set; } = (201, """{"id":"c_1","secret":"s3","name":"box"}""");
        public string Hardware { get; set; } = "number";
        public Device Device { get; private set; }

        public Scene()
        {
            Http = new Stand(path => path switch
            {
                "/clients" when Listing => (200, """{"clients":[{"id":"c_0","sameMachineAs":["other"]},{"id":"c_1","sameMachineAs":["box-ssh"]}]}"""),
                _ => Answer,
            });
            Device = Again();
        }

        /// <summary>Once paired, `clients` is only asked for the list.</summary>
        public bool Listing { get; set; }

        public Device Again() => Device = new Device(new ServerClient(Server.Url, "k", Http), Folder["app"], Folder["output"], () => Hardware, Screen);

        /// <summary>In place of the one with the real Cua.</summary>
        public DeviceScreen? Screen { get; set; }

        public async Task<WebSocket> Paired(AgentLevel level = AgentLevel.FilesAndCommands)
        {
            var accepting = Server.Accept();
            await Device.Pair(Name, level, "");
            Listing = true;
            return await Welcomed(await accepting);
        }

        public async Task<WebSocket> Welcomed(WebSocket socket)
        {
            Assert.StartsWith("""{"t":"hello","protocol":1,""", await SocketServer.Next(socket), StringComparison.Ordinal);
            await SocketServer.Send(socket, """{"t":"welcome","name":"box"}""");
            Assert.Contains("\"t\":\"state\"", await SocketServer.Next(socket));
            Assert.True(await Wait.Until(() => Device.Status is Device.State.Connected));
            return socket;
        }

        public void Dispose()
        {
            Device.Stop();
            Server.Dispose();
            Folder.Dispose();
        }
    }

    /// <summary>The next message of this kind.</summary>
    private static async Task<string> Next(WebSocket socket, string kind)
    {
        while (true)
        {
            var text = await SocketServer.Next(socket);
            if (text.Contains($"\"t\":\"{kind}\"", StringComparison.Ordinal)) return text;
            Assert.False(text.StartsWith("close", StringComparison.Ordinal), text);
        }
    }

    private static Task Test(Func<Scene, Task> test) => OneThread.Run(async () =>
    {
        using var scene = new Scene();
        await test(scene);
    }).WaitAsync(TimeSpan.FromSeconds(60));

    [Fact]
    public Task PairAndSayHello() => Test(async scene =>
    {
        var device = scene.Device;
        device.Start();
        Assert.Null(device.Pairing);
        Assert.False(device.NeedsStopKey);
        var accepting = scene.Server.Accept();
        await device.Pair(Name, AgentLevel.Files, "my desk");

        var asked = Assert.Single(scene.Http.Asked);
        Assert.StartsWith("POST /clients Bearer k ", asked, StringComparison.Ordinal);
        using (var body = JsonDocument.Parse(asked[asked.IndexOf('{', StringComparison.Ordinal)..]))
        {
            Assert.Equal((Name, "my desk", ThisMac.Mark("number")), (body.RootElement.GetProperty("name").GetString(), body.RootElement.GetProperty("description").GetString(), body.RootElement.GetProperty("machine").GetString()));
        }

        scene.Listing = true;
        using var socket = await accepting;
        Assert.StartsWith("GET /clients/connect HTTP/1.1", scene.Server.Request, StringComparison.Ordinal);
        Assert.Contains("X-Somora-Device: c_1:s3\r\n", scene.Server.Request, StringComparison.Ordinal);
        Assert.DoesNotContain("Bearer", scene.Server.Request, StringComparison.Ordinal);
        using (var hello = JsonDocument.Parse(await SocketServer.Next(socket)))
        {
            var h = hello.RootElement;
            Assert.Equal(("hello", 1, "files", false, false), (h.GetProperty("t").GetString(), h.GetProperty("protocol").GetInt32(), h.GetProperty("allows").GetString(), h.GetProperty("paused").GetBoolean(), h.GetProperty("screen").GetBoolean()));
            Assert.Equal((DeviceInfo.HomeFolder, DeviceInfo.HostName), (h.GetProperty("home").GetString(), h.GetProperty("host").GetString()));
            foreach (var field in new[] { "app", "user", "os" }) Assert.NotEqual("", h.GetProperty(field).GetString());
            foreach (var field in new[] { "programs", "hostKeys" }) Assert.Equal(JsonValueKind.Array, h.GetProperty(field).ValueKind);
        }
        // The server may have made another name of it.
        await SocketServer.Send(socket, """{"t":"welcome","name":"box-2"}""");
        Assert.Equal("""{"allows":"files","paused":false,"screen":false,"t":"state"}""", await SocketServer.Next(socket));
        Assert.True(await Wait.Until(() => device.Status is Device.State.Connected && device.Pairing!.Name == "box-2"));
        Assert.Equal($"Connected to {scene.Server.Url.Host}", device.Text(device.Pairing!));
        Assert.True(device.NeedsStopKey);
        Assert.True(device.IsHere("box-2", null));
        Assert.True(await Wait.Until(() => device.IsHere("box-ssh", "main")));
        // A shell over SSH may be another user's.
        Assert.False(device.IsHere("box-ssh", null));
        Assert.False(device.IsHere("other", "main"));

        // All of it is there after a restart.
        Assert.Equal(device.Pairing, scene.Again().Pairing);
        device.Stop();
    });

    [Fact]
    public Task NotPaired() => Test(async scene =>
    {
        var device = scene.Device;
        async Task<Device.Refusal> Refused() => await Assert.ThrowsAsync<Device.Refusal>(() => device.Pair(Name, AgentLevel.Files, ""));
        scene.Answer = (409, """{"error":"The name is taken.","suggestion":"box-3"}""");
        var taken = await Refused();
        Assert.Equal(("The name is taken.", "box-3"), (taken.Message, taken.SuggestedName));
        scene.Answer = (400, """{"error":"No."}""");
        Assert.Equal(("No.", null), (await Refused() is var no ? no.Message : "", no.SuggestedName));
        scene.Answer = (404, "");
        Assert.Equal("This server is too old for it. It needs a newer somora.", (await Refused()).Message);
        scene.Answer = (401, "");
        Assert.Equal("The server does not accept this key. On the server, somora key shows it.", (await Refused()).Message);
        Assert.Null(device.Pairing);

        // Not over an open line; the server is not even asked.
        var before = scene.Http.Asked.Count;
        using var folder = new TestFolder();
        var open = new Device(new ServerClient(new("http://192.0.2.1:18737"), "k", scene.Http), folder.Path, folder["out"], () => "n");
        Assert.Equal(Device.NotPrivate, (await Assert.ThrowsAsync<Device.Refusal>(() => open.Pair(Name, AgentLevel.Files, ""))).Message);
        Assert.Equal(before, scene.Http.Asked.Count);
    });

    [Fact]
    public Task TheSameMachineTomorrow() => Test(async scene =>
    {
        scene.Answer = (400, """{"error":"No."}""");
        await Assert.ThrowsAsync<Device.Refusal>(() => scene.Device.Pair(Name, AgentLevel.Files, ""));
        scene.Hardware = "another board";
        await Assert.ThrowsAsync<Device.Refusal>(() => scene.Again().Pair(Name, AgentLevel.Files, ""));
        Assert.All(scene.Http.Asked, a => Assert.Contains(ThisMac.Mark("number"), a, StringComparison.Ordinal));
        Assert.Equal(2, scene.Http.Asked.Count);
    });

    [Fact]
    public Task LevelsAndPause() => Test(async scene =>
    {
        using var socket = await scene.Paired(AgentLevel.Files);
        var device = scene.Device;
        File.WriteAllText(scene.Folder["a.txt"], "content");
        var path = JsonSerializer.Serialize(scene.Folder["a.txt"]);
        async Task<string> Asked(int id, string rest)
        {
            await SocketServer.Send(socket, $$"""{"t":"open","id":{{id}},"agent":"ada","session":"main",{{rest}}}""");
            while (true)
            {
                var text = await SocketServer.Next(socket);
                if (text.Contains($"\"id\":{id}", StringComparison.Ordinal)) return text;
            }
        }
        Assert.Contains("\"code\":\"files-only\"", await Asked(1, "\"op\":\"run\",\"command\":\"echo no\""));
        Assert.Contains("\"t\":\"done\"", await Asked(2, $"\"op\":\"read\",\"path\":{path},\"limit\":100"));
        Assert.Contains("\"code\":\"app-files\"", await Asked(3, $"\"op\":\"read\",\"path\":{JsonSerializer.Serialize(Path.Combine(scene.Folder.Path, DeviceFiles.Own, "device.json"))}"));

        device.Set(isPaused: true);
        Assert.Equal("Agent access is paused", device.Text(device.Pairing!));
        Assert.Equal("""{"allows":"files","paused":true,"screen":false,"t":"state"}""", await Next(socket, "state"));
        Assert.Contains("\"code\":\"paused\"", await Asked(4, $"\"op\":\"read\",\"path\":{path},\"limit\":100"));
        // Pausing outlives the app.
        Assert.True(new PairingFile(scene.Folder[Path.Combine("app", "device.json")]).Pairing(scene.Server.Url)!.IsPaused);

        device.Set(isPaused: false);
        device.Set(AgentLevel.Nothing);
        Assert.False(device.NeedsStopKey);
        Assert.Contains("\"code\":\"nothing-allowed\"", await Asked(5, $"\"op\":\"read\",\"path\":{path},\"limit\":100"));

        Assert.True(await Wait.Until(() => device.Activity.Latest().Count >= 4));
        Assert.All(device.Activity.Latest(), l => Assert.Equal("ada/main", l.Who));
        Assert.Null(device.Problem);
    });

    [Fact]
    public Task TheStopKey() => Test(async scene =>
    {
        using var socket = await scene.Paired();
        var shown = 0;
        scene.Device.OnStopped = () => shown++;
        await scene.Device.StopByKey();
        Assert.True(scene.Device.Pairing!.IsPaused);
        // It lifts nothing.
        await scene.Device.StopByKey();
        Assert.True(scene.Device.Pairing!.IsPaused);
        Assert.Equal(0, shown);
        Assert.Contains("\"paused\":true", await Next(socket, "state"));
    });

    [DeviceFact]
    public Task WhatAgentsDo() => Test(async scene =>
    {
        using var socket = await scene.Paired();
        var device = scene.Device;
        await SocketServer.Send(socket, """{"t":"open","id":1,"agent":"ada","op":"run","command":"sleep 30"}""");
        Assert.True(await Wait.Until(() => device.Deeds.Count == 1));
        var menu = new TrayMenu();
        string Written() => string.Join('\n', menu.Entries(null, [], device).Select(e => e.Text));
        Assert.Contains("\nThis PC for agents: files and commands\n    ada: run sleep 30\nPause Agent Access\nThis PC…\nActivity…\n", Written());
        Assert.Equal("somora, not connected, ada at work on this PC", TrayMenu.Symbol(null, device).Tip);

        var opened = 0;
        menu.OnDevice = () => opened++;
        menu.Entries(null, [], device).Single(e => e.Text == "Pause Agent Access").Action!();
        Assert.Contains("\"code\":\"stopped\"", await Next(socket, "fail"));
        Assert.True(await Wait.Until(() => device.Deeds.Count == 0));
        Assert.Contains("\nThis PC for agents: paused\nAllow Agent Access Again\n", Written());
        Assert.Equal(0, opened);

        // What runs in the background is shown when agents are stopped, and can be ended.
        device.Set(isPaused: false);
        await SocketServer.Send(socket, """{"t":"open","id":2,"agent":"ada","op":"job-start","job":"j1","command":"sleep 30"}""");
        Assert.Contains("\"id\":2", await Next(socket, "done"));
        device.OnStopped = () => opened++;
        await device.StopByKey();
        Assert.Equal(1, opened);
        // It was started without a session, which must not make it unknown.
        Assert.Null(Assert.Single(device.Remaining.Jobs).Session);
        await device.End(device.Remaining.Jobs[0]);
        Assert.True(device.Remaining.IsEmpty);

        // Quitting says so in the log.
        device.Set(isPaused: false);
        await SocketServer.Send(socket, """{"t":"open","id":3,"agent":"ada","op":"run","command":"sleep 31"}""");
        Assert.True(await Wait.Until(() => device.Deeds.Any(d => d.What == "sleep 31")));
        device.Quit();
        Assert.Contains(device.Activity.Latest(), l => l is { What: "sleep 31", Outcome: "the app was quit" });
    });

    /// <summary>The level with the screen, from the choice to a hand and the shortcut that ends it.</summary>
    [DeviceFact]
    public Task TheScreen() => Test(async scene =>
    {
        var script = scene.Folder["cua-driver"];
        File.WriteAllText(script, ScreenHandsTests.FakeCua);
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(script, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        var person = new Platform.PersonInput { Idle = () => 100, Front = () => null, TopWindow = (_, _) => 7, LetGo = () => { } };
        scene.Screen = new DeviceScreen(new CuaDriver(script, "ai.somora.test"), person);
        var device = scene.Again();
        device.Start();
        var accepting = scene.Server.Accept();
        await device.Pair(Name, AgentLevel.Screen, "");
        scene.Listing = true;
        using var socket = await accepting;
        Assert.Contains("\"screen\":true", await SocketServer.Next(socket));
        await SocketServer.Send(socket, """{"t":"welcome","name":"box"}""");
        Assert.Contains("\"screen\":true", await Next(socket, "state"));
        Assert.Equal(AgentLevel.Screen, device.Pairing!.Level());
        async Task<string> Asked(int id, string rest)
        {
            await SocketServer.Send(socket, $$"""{"t":"open","id":{{id}},"agent":"ada","session":"main","turn":"t1","op":"screen",{{rest}}}""");
            while (true)
            {
                var text = await SocketServer.Next(socket);
                if (text.Contains($"\"id\":{id}", StringComparison.Ordinal) || text.Contains($"\"id\": {id}", StringComparison.Ordinal)) return text;
            }
        }
        Assert.Contains("\"app\":\"Forms\"", await Asked(1, "\"action\":\"windows\""));
        Assert.Contains("\"look\":1", await Asked(2, "\"action\":\"look\",\"window\":7,\"picture\":false"));
        Assert.Null(device.Controlling);
        Assert.Contains("\"outcome\":\"done\"", await Asked(3, "\"action\":\"act\",\"verb\":\"click\",\"element\":\"1.1\",\"window\":7"));
        Assert.True(await Wait.Until(() => device.Controlling == "ada"));
        Assert.EndsWith(", ada uses the screen; Ctrl+Alt+End stops it", TrayMenu.Symbol(null, device).Tip, StringComparison.Ordinal);
        Assert.Equal(TrayLook.Screen, TrayMenu.Symbol(null, device).Look);
        Assert.Contains("\nThis PC for agents: files, commands and screen\nada uses the screen  (Ctrl+Alt+End stops it)\n", string.Join('\n', new TrayMenu().Entries(null, [], device).Select(e => e.Text)));

        // The shortcut ends a slow hand at once, and Cua with it.
        await SocketServer.Send(socket, """{"t":"open","id":4,"agent":"ada","session":"main","turn":"t1","op":"screen","action":"act","verb":"click","element":"2.5","window":7}""");
        Assert.True(await Wait.Until(() => device.Deeds.Count(d => d.Outcome is null) == 1));
        await Task.Delay(200);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        await device.StopByKey();
        Assert.Contains("\"code\":\"stopped\"", await Next(socket, "fail"));
        Assert.True(await Wait.Until(() => device.Controlling is null));
        Assert.True(clock.Elapsed.TotalSeconds < 1);
        Assert.False(await scene.Screen.Cua.IsRunning);
        Assert.Contains("\"code\":\"paused\"", await Asked(5, "\"action\":\"windows\""));
        device.Set(isPaused: false);
        device.Set(AgentLevel.FilesAndCommands);
        Assert.Contains("\"code\":\"no-screen\"", await Asked(6, "\"action\":\"windows\""));

        // Never what was in the windows, only which program.
        Assert.True(await Wait.Until(() => device.Activity.Latest().Any(l => l.Outcome.StartsWith("done in Forms", StringComparison.Ordinal))));
    });

    [Fact]
    public Task HowALineEnds() => Test(async scene =>
    {
        var device = scene.Device;
        // Gone without a word: it comes back after a second.
        (await scene.Paired()).Abort();
        using (var second = await scene.Server.Accept())
        {
            Assert.IsNotType<Device.State.Connected>(device.Status);
            await scene.Welcomed(second);
            await SocketServer.End(second, 4010, "protocol 2");
            Assert.True(await Wait.Until(() => device.Status is Device.State.Waiting));
            Assert.Equal("Not connected. The app and the server do not match: protocol 2", device.Text(device.Pairing!));
        }
        // That one waits for half a minute, unless something changes here.
        var accepting = scene.Server.Accept();
        device.Wake();
        using (var third = await scene.Welcomed(await accepting))
        {
            await SocketServer.End(third, 4001, "");
            Assert.True(await Wait.Until(() => device.Status is Device.State.Waiting));
            Assert.Equal("Not connected. This PC is connected from another copy of the app.", device.Text(device.Pairing!));
        }
        // The server forgot it.
        accepting = scene.Server.Accept("401 Unauthorized");
        device.Wake();
        await accepting;
        Assert.True(await Wait.Until(() => device.Status is Device.State.Removed));
        Assert.Equal("The server no longer knows this PC. Stop using it here, then set it up again.", device.Text(device.Pairing!));
        // Nothing to tell a server that knows nothing.
        var before = scene.Http.Asked.Count;
        Assert.Null(await device.Unpair());
        Assert.Equal(before, scene.Http.Asked.Count);
        Assert.Null(scene.Again().Pairing);
    });

    [Fact]
    public Task StopUsingIt() => Test(async scene =>
    {
        using var socket = await scene.Paired();
        scene.Answer = (200, """{"ok":true}""");
        var changes = 0;
        scene.Device.Changed += () => changes++;
        Assert.Null(await scene.Device.Unpair());
        Assert.Null(scene.Device.Pairing);
        Assert.NotEqual(0, changes);
        Assert.StartsWith("DELETE /clients/c_1 ", scene.Http.Asked.Last(), StringComparison.Ordinal);
        Assert.Equal("close 1001", await SocketServer.Next(socket));
        Assert.Null(scene.Again().Pairing);
        Assert.Contains("\nUse This PC with Agents…\nActivity…\n", string.Join('\n', new TrayMenu().Entries(null, [], scene.Device).Select(e => e.Text)));
    });

    [Fact]
    public Task TheServerDoesNotConfirm() => Test(async scene =>
    {
        using var socket = await scene.Paired();
        scene.Answer = (500, "");
        Assert.Equal("This PC is closed to agents. The server did not confirm it, so its name may still be listed there: The server answered with status 500.", await scene.Device.Unpair());
        Assert.Null(scene.Again().Pairing);
    });

    [Fact]
    public void WhatThePersonChooses()
    {
        Assert.Equal(["Nothing", "Files", "Files and commands", "Files, commands and screen"], AgentLevels.All.Select(AgentLevels.Title));
        Assert.All(AgentLevels.All, l => Assert.StartsWith("Agents ", l.Explanation(), StringComparison.Ordinal));
        Assert.Equal("window.somoraMacClient = undefined", Bridge.Client(null));
        Assert.Contains("window.somoraMacClient = \"c_1\";", Bridge.Script(null, null, "c_1"));
        Assert.Equal("box", new LaunchOptions(["--device", "box"]).Device);
    }
}
