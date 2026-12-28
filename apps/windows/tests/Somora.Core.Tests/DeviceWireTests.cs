using System.Text;
using System.Text.Json;

namespace Somora.Core.Tests;

public class DeviceWire
{
    [Fact]
    public void Frames()
    {
        var frame = DeviceProtocol.Frame(0x0102_0304, 2, "hi"u8);
        Assert.Equal([1, 2, 3, 4, 2, 104, 105], frame);
        // A slice, as it comes from the line.
        var back = DeviceProtocol.Parse(new byte[] { 9 }.Concat(frame).ToArray().AsMemory(1))!.Value;
        Assert.Equal((0x0102_0304u, (byte)2, "hi"), (back.Id, back.Channel, Encoding.UTF8.GetString(back.Data.Span)));
        Assert.Null(DeviceProtocol.Parse(new byte[] { 1, 2, 3 }));
        // Numbers go up to the last, and a frame may be empty.
        var last = DeviceProtocol.Parse(DeviceProtocol.Frame(uint.MaxValue, 0, []))!.Value;
        Assert.Equal((uint.MaxValue, 0), (last.Id, last.Data.Length));
    }

    [Fact]
    public void Read()
    {
        var request = Assert.IsType<ServerMessage.Open>(ServerMessage.Parse("""{"t":"open","id":7,"op":"run","agent":"ada","command":"ls","timeoutMs":60000,"terminal":{"cols":80,"rows":24},"more":1}""")).Request;
        Assert.Equal((7u, "ls", new TerminalSize(80, 24), null), (request.Id, request.Command, request.Terminal, request.Session));
        Assert.Equal(new ServerMessage.Resize(3, new(1, 2)), ServerMessage.Parse("""{"t":"resize","id":3,"cols":1,"rows":2}"""));
        Assert.Equal(new ServerMessage.Unknown(), ServerMessage.Parse("""{"t":"later"}"""));
        Assert.Equal(new ServerMessage.Welcome("mac"), ServerMessage.Parse("""{"t":"welcome","protocol":1,"name":"mac"}"""));
        Assert.Equal(new ServerMessage.Renamed("mac"), ServerMessage.Parse("""{"t":"name","name":"mac"}"""));
        Assert.Equal(new ServerMessage.End(uint.MaxValue), ServerMessage.Parse("""{"t":"end","id":4294967295}"""));
        Assert.Equal(new ServerMessage.Cancel(1), ServerMessage.Parse("""{"id":1,"t":"cancel"}"""));
    }

    [Theory]
    [InlineData("nothing")]
    [InlineData("[]")]
    [InlineData("""{"id":1}""")]
    [InlineData("""{"t":"welcome"}""")]
    [InlineData("""{"t":"end","id":-1}""")]
    [InlineData("""{"t":"end","id":"1"}""")]
    [InlineData("""{"t":"resize","id":1,"cols":80}""")]
    [InlineData("""{"t":"open","id":1,"op":"run"}""")]
    [InlineData("""{"t":"open","id":1,"op":null,"agent":"ada"}""")]
    [InlineData("""{"t":"open","id":1,"op":"run","agent":"ada","command":5}""")]
    public void NoMessage(string text) => Assert.ThrowsAny<JsonException>(() => ServerMessage.Parse(text));

    [Fact]
    public void Said()
    {
        var hello = new DeviceHello { App = "0.1", Allows = Allows.FilesAndCommands, Paused = false, Screen = false, Home = "/home/ada", User = "ada", Host = "box", Os = "Linux 6", Programs = ["tmux"], HostKeys = [] };
        Assert.Equal("""{"t":"hello","protocol":1,"app":"0.1","allows":"files and commands","paused":false,"screen":false,"home":"/home/ada","user":"ada","host":"box","os":"Linux 6","programs":["tmux"],"hostKeys":[]}""", Sorted(hello.ToJson(), "t", "protocol"));
        Assert.Equal("""{"t":"state","allows":"files","paused":true,"screen":false}""", Sorted(new DeviceState(Allows.Files, true, false).ToJson(), "t"));
    }

    /// <summary>The order of fields does not matter; these first.</summary>
    private static string Sorted(string json, params string[] first)
    {
        using var document = JsonDocument.Parse(json);
        var fields = document.RootElement.EnumerateObject().ToList();
        return "{" + string.Join(',', fields.OrderBy(f => Array.IndexOf(first, f.Name) is >= 0 and var at ? at : first.Length).Select(f => $"\"{f.Name}\":{f.Value.GetRawText()}")) + "}";
    }

    [Fact]
    public void Names()
    {
        Assert.Equal("macbook", ThisMac.SuggestedName("Adas MacBook Pro"));
        Assert.Equal("buro-rechner-2", ThisMac.SuggestedName("Büro Rechner (2)"));
        Assert.Equal("mac-studio", ThisMac.SuggestedName("Mac\u00a0Studio von Ada"));
        Assert.Equal("mac-mini", ThisMac.SuggestedName("MacMini von Ada"));
        Assert.Equal("mini-mac", ThisMac.SuggestedName("Mini Mac"));
        Assert.Equal("desktop-1a2b3c", ThisMac.SuggestedName("DESKTOP-1A2B3C"));
        Assert.Equal("mac", ThisMac.SuggestedName("!!"));
        Assert.True(ThisMac.IsName("mac-studio_2"));
        foreach (var bad in new[] { "a b", "", "mac\n", "büro" }) Assert.False(ThisMac.IsName(bad));
        Assert.Equal(ThisMac.Mark("ABC-1"), ThisMac.Mark("abc-1 "));
        // As the server computes it.
        Assert.StartsWith("c69f0fdc55413535", ThisMac.Mark("ABC-1"));
    }

    [Fact]
    public void PrivateWays()
    {
        Assert.True(PrivateLine.Leads(new Uri("https://somora.example")));
        Assert.True(PrivateLine.Leads(new Uri("http://127.0.0.1:18737")));
        Assert.True(PrivateLine.Leads(new Uri("http://localhost:18737")));
        Assert.False(PrivateLine.Leads(new Uri("http://192.0.2.7:18737")));
        // Connected to is what was checked, not a name that is asked again.
        Assert.Equal("http://127.0.0.1:18737", PrivateLine.Way(new Uri("http://127.0.0.1:18737"))!.OriginalString);
        Assert.Contains(PrivateLine.Way(new Uri("http://localhost:18737"))!.Host, new[] { "127.0.0.1", "[::1]" });
        Assert.Equal("somora.example", PrivateLine.Way(new Uri("https://somora.example"))!.Host);
        Assert.Equal("127.0.0.1", PrivateLine.Source("127.0.0.1"));
        Assert.True(PrivateLine.IsTailscale("100.64.0.1"));
        Assert.True(PrivateLine.IsTailscale("FD7A:115C:A1E0::1"));
        foreach (var other in new[] { "100.128.0.1", "100.63.1.1", "100.64.0", "100.64.0.x", "10.64.0.1", "" }) Assert.False(PrivateLine.IsTailscale(other));
    }

    [Fact]
    public void Uptimes()
    {
        Assert.Equal("up 0:05", DeviceInfo.UptimeText(TimeSpan.FromMinutes(5)));
        Assert.Equal("up 1 day, 0:00", DeviceInfo.UptimeText(TimeSpan.FromDays(1)));
        Assert.Equal("up 3 days, 14:02", DeviceInfo.UptimeText(new TimeSpan(3, 14, 2, 59)));
    }

    [Fact]
    public void HostKeys()
    {
        using var root = new TestFolder();
        File.WriteAllText(root["ssh_host_rsa_key.pub"], "ssh-rsa BBBB root@box\n");
        File.WriteAllText(root["ssh_host_ed25519_key.pub"], "ssh-ed25519 AAAA root@box\n");
        File.WriteAllText(root["ssh_host_rsa_key"], "secret one\n");
        Assert.Equal(["AAAA", "BBBB"], DeviceInfo.HostKeys(root.Path));
        Assert.Empty(DeviceInfo.HostKeys(root["none"]));
    }
}

public class DeviceMemory
{
    [Fact]
    public void Repeats()
    {
        var repeats = new DeedRepeats();
        var start = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000);
        DeviceDeed Deed(string what, double at, double took = 0.1, string outcome = "code 0") =>
            new() { Agent = "ada", Kind = "run", What = what, Started = start.AddSeconds(at), Outcome = outcome, Ended = start.AddSeconds(at + took) };
        static IEnumerable<string> Outcomes(IEnumerable<DeviceDeed> deeds) => deeds.Select(d => $"{d.What}: {d.Outcome}");
        string At(double seconds) => DeviceLog.Stamp(start.AddSeconds(seconds), "HH:mm");

        Assert.Equal(["look: code 0"], Outcomes(repeats.Add(Deed("look", 0))));
        Assert.True(repeats.IsRepeat(Deed("look", 5), start.AddSeconds(5)));
        Assert.False(repeats.IsRepeat(Deed("other", 5), start.AddSeconds(5)));
        for (var n = 1; n <= 20; n++) Assert.Empty(repeats.Add(Deed("look", n * 5)));
        // What takes its time is always worth a line, and so is another end.
        Assert.Equal(["build: code 0"], Outcomes(repeats.Add(Deed("build", 101, took: 60))));
        Assert.Equal(["build: code 0"], Outcomes(repeats.Add(Deed("build", 200, took: 60))));
        Assert.Equal([$"look: code 0, 20 more times until {At(100)}", "look: code 1"], Outcomes(repeats.Add(Deed("look", 105, outcome: "code 1"))));
        Assert.Empty(repeats.Add(Deed("look", 110, outcome: "code 1")));
        // Over for a while: said with the next thing that happens.
        Assert.Equal([$"look: code 1, 1 more time until {At(110)}", "other: code 0"], Outcomes(repeats.Add(Deed("other", 800))));
        // A long watch is heard of once an hour.
        Assert.Equal(3, Enumerable.Range(0, 1500).SelectMany(n => repeats.Add(Deed("watch", 1000 + n * 5))).Count());
        Assert.Single(repeats.Settle());
        Assert.Empty(repeats.Settle());
    }

    /// <summary>Every screen line stands on its own in the log.</summary>
    [Fact]
    public void ScreenLinesStand()
    {
        var repeats = new DeedRepeats();
        for (var n = 0; n < 3; n++)
        {
            var at = DateTimeOffset.Now.AddSeconds(n);
            var deed = new DeviceDeed { Agent = "ada", Session = "main", Kind = "look", What = "window w41", Started = at };
            Assert.False(repeats.IsRepeat(deed, at));
            Assert.Single(repeats.Add(deed with { Outcome = "looked at Forms", Ended = at }));
        }
    }

    [Fact]
    public void Log()
    {
        using var root = new TestFolder();
        var log = new DeviceLog(root["Activity"]);
        Assert.Empty(log.Latest());
        var now = DateTimeOffset.Now;
        var deed = new DeviceDeed { Agent = "ada", Session = "main", Kind = "run", What = "echo a\n\techo b", Started = now, Outcome = "code 0" };
        log.Add(deed);
        log.Add(deed with { Outcome = "code 1" });
        log.Add(deed with { Session = null, What = """PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; export PATH; tmux ls \""", Outcome = "code 2", Ended = now.AddSeconds(119) });
        log.Add(deed with { Outcome = "code 3", Ended = now.AddSeconds(200) });
        var lines = log.Latest();
        Assert.Equal(["code 3, 3 min", "code 2, 119 s", "code 1", "code 0"], lines.Select(l => l.Outcome));
        Assert.Equal(("ada/main", "echo a\\n\\techo b"), (lines[3].Who, lines[3].What));
        Assert.Equal(("ada", @"tmux ls \\"), (lines[1].Who, lines[1].What));
        Assert.Equal(["code 3, 3 min"], log.Latest(1).Select(l => l.Outcome));
        if (!OperatingSystem.IsWindows()) Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(log.File()));
    }

    [Fact]
    public void Pairings()
    {
        using var root = new TestFolder();
        var file = new PairingFile(root["device.json"]);
        Uri one = new("https://one.example"), two = new("https://two.example");
        Assert.Null(file.Pairing(one));
        file.Set(new Pairing { Id = "c_1", Secret = "s", Name = "mac", Allows = Allows.Files }, one);
        file.Set(new Pairing { Id = "c_2", Secret = "t", Name = "mac", Allows = Allows.Nothing }, two);
        file.Set(null, two);
        Assert.Equal(Allows.Files, file.Pairing(one)?.Allows);
        Assert.Null(file.Pairing(two));
        Assert.DoesNotContain("Secret", file.Pairing(one)!.ToString());
    }

    /// <summary>A file of an app from before the screen.</summary>
    [Fact]
    public void OldPairing()
    {
        var read = JsonSerializer.Deserialize<Pairing>("""{"id":"c_1","secret":"s","name":"mac","allows":"files and commands","isPaused":false}""", Json.Options)!;
        Assert.Equal((Allows.FilesAndCommands, false, false), (read.Allows, read.Screen, read.AllowsScreen));
        Assert.True((read with { Screen = true }).AllowsScreen);
        // Only on top of commands.
        Assert.False((read with { Screen = true, Allows = Allows.Files }).AllowsScreen);
        // Whether it is paused has to be said; a level nobody knows is none.
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<Pairing>("""{"id":"c_1","secret":"s","name":"mac","allows":"files"}""", Json.Options));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<Pairing>("""{"id":"c_1","secret":"s","name":"mac","allows":"Files","isPaused":false}""", Json.Options));
    }

    [Fact]
    public void Sessions()
    {
        Assert.Equal([new DeviceTmux.Session("fix", "ada"), new("x y", "bob")], DeviceTmux.Parse("mine\t\nfix\tada\nx y\tbob\n"));
        Assert.Empty(DeviceTmux.Parse(""));
    }
}
