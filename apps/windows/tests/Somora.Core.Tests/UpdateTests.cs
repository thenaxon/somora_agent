using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Text;
using Chaos.NaCl;
using Somora.App;
using Somora.Core.Platform;
using Somora.Core.Platform.Windows;
using Somora.Terminal;

namespace Somora.Core.Tests;

/// <summary>New versions: the feed, what waits, when the person is asked, and putting the files
/// in place. The Mac app leaves all this to Sparkle and has no tests of it.</summary>
public sealed class UpdateTests : IDisposable
{
    private readonly TestFolder root = new();
    private readonly WebFolder web = new();

    public void Dispose()
    {
        web.Dispose();
        root.Dispose();
    }

    /// <summary>Serves files from memory on this machine.</summary>
    private sealed class WebFolder : IDisposable
    {
        private readonly HttpListener listener = new();
        public Dictionary<string, byte[]> Files { get; } = [];
        public List<string> Asked { get; } = [];
        public string? Agent { get; private set; }
        public Uri Url { get; }

        public WebFolder()
        {
            using (var free = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0))
            {
                free.Start();
                // Under this name Windows lets anybody listen.
                Url = new($"http://localhost:{((IPEndPoint)free.LocalEndpoint).Port}/");
            }
            listener.Prefixes.Add(Url.OriginalString);
            listener.Start();
            _ = Serve();
        }

        private async Task Serve()
        {
            while (listener.IsListening)
            {
                HttpListenerContext context;
                try { context = await listener.GetContextAsync(); }
                catch (Exception e) when (e is HttpListenerException or ObjectDisposedException) { return; }
                var name = context.Request.Url!.AbsolutePath[1..];
                lock (Asked) Asked.Add(name);
                Agent = context.Request.Headers["User-Agent"];
                if (Files.TryGetValue(name, out var file))
                {
                    context.Response.ContentLength64 = file.Length;
                    try { await context.Response.OutputStream.WriteAsync(file); } catch (HttpListenerException) { }
                }
                else context.Response.StatusCode = 404;
                context.Response.Close();
            }
        }

        public void Dispose() => listener.Close();
    }

    private static string Item(string version, string url, string more = "", string signature = "") => $"""
            <item>
              <title>somora {version}</title>
              <pubDate>Thu, 24 Dec 2026 13:05:23 +0000</pubDate>
              <sparkle:version>{version}</sparkle:version>
              <sparkle:shortVersionString>{version}</sparkle:shortVersionString>{more}
              <enclosure url="{url}" {(signature.Length == 0 ? "" : $"sparkle:edSignature=\"{signature}\" ")}length="5" type="application/octet-stream"/>
            </item>
        """;

    private static byte[] Feed(params string[] items) => Encoding.UTF8.GetBytes($"""
        <?xml version="1.0" encoding="utf-8"?>
        <rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
          <channel>
            <title>somora for Windows</title>
        {string.Join('\n', items)}
          </channel>
        </rss>
        """);

    /// <summary>What scripts/build.ps1 packs.</summary>
    private static byte[] Archive(string version)
    {
        using var bytes = new MemoryStream();
        using (var zip = new ZipArchive(bytes, ZipArchiveMode.Create))
        {
            foreach (var name in new[] { "Somora.exe", "somora-terminal.exe", "Assets/somora.ico", Installing.List })
            {
                using var file = new StreamWriter(zip.CreateEntry($"somora/{name}").Open());
                file.Write($"{name} {version}");
            }
        }
        return bytes.ToArray();
    }

    private UpdateFeed Local(string? key = null, string version = "0.1.0") => new(new(web.Url, "appcast.xml"), key, version);

    // The feed

    [Fact]
    public async Task FindsTheNewest()
    {
        web.Files["appcast.xml"] = Feed(Item("0.2.0", "somora-0.2.0.zip"), Item("0.10.0", "somora-0.10.0.zip"), Item("0.1.0", "x.zip"));
        Assert.Equal(new Update("0.10.0", new(web.Url, "somora-0.10.0.zip"), ""), await Local().Look());
        Assert.Matches(@"^somora-windows/\S+ \(Windows \d+\.\d+\.\d+; x64\)$", web.Agent);
        Assert.Null(await Local(version: "0.10.0").Look());
        Assert.Null(await Local(version: "1.0").Look());
    }

    [Fact]
    public void NamesItself() => Assert.Equal("somora-windows/0.1.0 (Windows 10.0.26200; x64)", AppVersion.UserAgentOf("0.1.0", new(10, 0, 26200, 0)));

    [Fact]
    public async Task PassesOver()
    {
        web.Files["appcast.xml"] = Feed(
            Item("0.5.0", "a.zip", "<sparkle:minimumSystemVersion>999.0</sparkle:minimumSystemVersion>"),
            Item("0.4.0", "http://example.com/a.zip"),
            Item("0.3.0", ""),
            Item("0.2.0", "a.zip", "<sparkle:minimumSystemVersion>1.0</sparkle:minimumSystemVersion>"));
        Assert.Equal("0.2.0", (await Local().Look())?.Version);
    }

    [Fact]
    public async Task SaysWhatIsWrong()
    {
        async Task<string> Problem() => (await Assert.ThrowsAsync<UpdateProblem>(() => Local().Look())).Message;
        Assert.Equal("An error occurred in retrieving update information. Please try again later.", await Problem());
        web.Files["appcast.xml"] = "<rss><channel>"u8.ToArray();
        Assert.Equal("An error occurred while parsing the update feed.", await Problem());
    }

    [Fact]
    public async Task FromAFile()
    {
        File.WriteAllBytes(root["appcast.xml"], Feed(Item("0.2.0", "new.zip")));
        File.WriteAllText(root["new.zip"], "hello");
        var feed = new UpdateFeed(new(root["appcast.xml"]), null, "0.1.0");
        var update = await feed.Look();
        await feed.Download(update!, root["got.zip"]);
        Assert.Equal("hello", File.ReadAllText(root["got.zip"]));
    }

    [Fact]
    public async Task OnlyFromASafePlace()
    {
        Assert.Null(UpdateFeed.Make(new("http://example.com/appcast.xml")));
        Assert.Null(UpdateFeed.Make(new("file://server/share/appcast.xml")));
        Assert.NotNull(UpdateFeed.Make(new("https://example.com/appcast.xml")));
        Assert.NotNull(UpdateFeed.Make(new("http://localhost:8000/appcast.xml")));
        Assert.Equal(new("https://x.example/a.xml"), new LaunchOptions(["--feed", "https://x.example/a.xml"]).Feed);
        Assert.Null(new LaunchOptions(["--feed"]).Feed);
        await Task.CompletedTask;
    }

    [Fact]
    public async Task Signatures()
    {
        Ed25519.KeyPairFromSeed(out var publicKey, out var secret, new byte[32]);
        string Sign(byte[] data) => Convert.ToBase64String(Ed25519.Sign(data, secret));
        var key = Convert.ToBase64String(publicKey);
        var file = "hello"u8.ToArray();
        web.Files["a.zip"] = file;
        web.Files["appcast.xml"] = Feed(Item("0.2.0", "a.zip", signature: Sign(file)));

        // The feed itself has to be signed too.
        await Assert.ThrowsAsync<UpdateProblem>(() => Local(key).Look());
        web.Files["appcast.xml.signature"] = Encoding.ASCII.GetBytes(Sign(web.Files["appcast.xml"]));
        var update = await Local(key).Look();
        await Local(key).Download(update!, root["a.zip"]);
        Assert.Equal("hello", File.ReadAllText(root["a.zip"]));

        foreach (var signature in new[] { Sign("other"u8.ToArray()), "", "no base64" })
        {
            var e = await Assert.ThrowsAsync<UpdateProblem>(() => Local(key).Download(update! with { Signature = signature }, root["b.zip"]));
            Assert.StartsWith("The update is improperly signed", e.Message);
            Assert.False(File.Exists(root["b.zip"]));
        }
        // A key that cannot be read is not the same as none.
        await Assert.ThrowsAsync<UpdateProblem>(() => Local("broken").Download(update!, root["b.zip"]));
        // Without a key a signature does not matter.
        await Local().Download(update! with { Signature = "x" }, root["b.zip"]);
        await Assert.ThrowsAsync<UpdateProblem>(() => Local().Download(update! with { File = new(web.Url, "gone.zip") }, root["c.zip"]));
    }

    // What waits

    private UpdateStore Store()
    {
        Directory.CreateDirectory(root["app"]);
        return new(root["Updates"], root["app"]);
    }

    private static void Put(UpdateStore store, string version)
    {
        store.Make();
        File.WriteAllBytes(store.Download, Archive(version));
        store.Unpack(version);
    }

    [Fact]
    public void Waits()
    {
        var store = Store();
        Assert.Null(store.Ready);
        Assert.False(store.InstallAtStart("0.1.0", _ => true));
        Put(store, "0.2.0");
        Put(store, "0.3.0");
        Assert.Equal("0.3.0", store.Ready?.Version);
        Assert.Equal("Somora.exe 0.3.0", File.ReadAllText(Path.Combine(store.Ready!.Files, "Somora.exe")));
        // The older one and the archive are gone.
        Assert.Equal(2, Directory.GetFileSystemEntries(root["Updates"]).Length);
        // Another copy of the app has nothing to do with it.
        Assert.Null(new UpdateStore(root["Updates"], root["other"]).Ready);

        ProcessStartInfo? started = null;
        Assert.False(store.InstallAtStart("0.3.0", _ => true));
        Assert.False(store.InstallAtStart("0.10.0", _ => true));
        Assert.True(store.InstallAtStart("0.1.0", s => (started = s) is not null));
        Assert.Equal(Path.Combine(store.Ready.Files, "somora-terminal.exe"), started!.FileName);
        Assert.Equal([HelperCommand.Install, store.Ready.Files, root["app"], $"{Environment.ProcessId}", Path.Combine(root["Updates"], "failed.txt"), Path.Combine(root["app"], "Somora.exe")], started.ArgumentList);
        // Only once by itself, or the app would never open; with "Quit somora" again.
        Assert.False(store.InstallAtStart("0.1.0", _ => true));
        Assert.True(store.Install(relaunches: false, s => (started = s) is not null));
        Assert.Equal(5, started.ArgumentList.Count);

        store.Clear();
        Assert.Null(store.Ready);
        Assert.Empty(Directory.GetFileSystemEntries(root["Updates"]));
    }

    [Fact]
    public void NoArchive()
    {
        var store = Store();
        store.Make();
        File.WriteAllText(store.Download, "no zip");
        Assert.Throws<UpdateProblem>(() => store.Unpack("0.2.0"));
        File.WriteAllBytes(store.Download, []);
        using (var zip = ZipFile.Open(root["empty.zip"], ZipArchiveMode.Create)) zip.CreateEntry("readme.txt");
        File.Copy(root["empty.zip"], store.Download, overwrite: true);
        Assert.Throws<UpdateProblem>(() => store.Unpack("0.2.0"));
        Assert.Empty(Directory.GetFileSystemEntries(root["Updates"]));
    }

    // Putting it in place

    private static void Write(string folder, params string[] files)
    {
        foreach (var file in files)
        {
            var path = Path.Combine(folder, file);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, $"{Path.GetFileName(folder)}: {file}");
        }
    }

    private static string[] Content(string folder) => [.. Directory.GetFiles(folder, "*", SearchOption.AllDirectories).Select(f => $"{Path.GetRelativePath(folder, f).Replace('\\', '/')} = {(Path.GetFileName(f) == Installing.List ? "" : File.ReadAllText(f))}").Order(StringComparer.Ordinal)];

    [Fact]
    public void Replaces()
    {
        Write(root["old"], "a.dll", "gone.dll", "sub/b.dll", "mine.txt");
        File.WriteAllText(Path.Combine(root["old"], Installing.List), "a.dll\r\ngone.dll\r\nsub\\b.dll\r\n..\\outside.txt\r\n");
        File.WriteAllText(root["outside.txt"], "stays");
        Write(root["new"], "a.dll", "sub/b.dll", "sub/more/c.dll", Installing.List);
        Installing.Replace(root["new"], root["old"], TimeSpan.Zero);
        Assert.Equal(["a.dll = new: a.dll", "files.txt = ", "mine.txt = old: mine.txt", "sub/b.dll = new: sub/b.dll", "sub/more/c.dll = new: sub/more/c.dll"], Content(root["old"]));
        Assert.True(File.Exists(root["outside.txt"]));
        Assert.False(Directory.Exists(Path.Combine(root["old"], HelperCommand.InstallFolder)));
    }

    [Fact]
    public void AllOrNothing()
    {
        Write(root["old"], "a.dll", "b.dll");
        Write(root["new"], "a.dll", "b.dll", "c.dll/d.dll");
        var before = Content(root["old"]);
        using (new FileStream(Path.Combine(root["old"], "b.dll"), FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            Assert.Throws<IOException>(() => Installing.Replace(root["new"], root["old"], TimeSpan.Zero));
        }
        Assert.Equal(before, Content(root["old"]));

        // A step in the middle: a file stands where a folder has to be.
        Write(root["old"], "c.dll");
        before = Content(root["old"]);
        Assert.ThrowsAny<IOException>(() => Installing.Replace(root["new"], root["old"], TimeSpan.Zero));
        Assert.Equal(before, Content(root["old"]).Where(l => !l.StartsWith(HelperCommand.InstallFolder, StringComparison.Ordinal)));
    }

    [Fact]
    public void SaysWhyNot()
    {
        Write(root["old"], "a.dll");
        Assert.Equal(1, Installing.Run(root["missing"], root["old"], int.MaxValue, root["failed.txt"], null));
        var store = new UpdateStore(root.Path, root["old"]);
        var report = store.TakeReport();
        Assert.StartsWith("The update could not be installed: ", report);
        Assert.Contains("missing", report);
        Assert.Null(store.TakeReport());
        Write(root["new"], "a.dll");
        Assert.Equal(0, Installing.Run(root["new"], root["old"], int.MaxValue, root["failed.txt"], null));
        Assert.Null(store.TakeReport());
    }

    // When the person is asked

    private sealed class Person : IUpdateWindows
    {
        public List<string> Seen { get; } = [];
        public (bool, bool)? MayCheckAnswer { get; set; } = (true, false);
        public UpdateAnswer OfferAnswer { get; set; }
        public bool? DownloadsAnswer { get; set; }
        public bool InstallsNow { get; set; }

        public Task<(bool Checks, bool Downloads)?> MayCheck()
        {
            Seen.Add("may check?");
            return Task.FromResult(MayCheckAnswer);
        }

        public Task<(UpdateAnswer Answer, bool? Downloads)> Offer(string version, string have, bool isReady, bool? downloads)
        {
            Seen.Add($"{version} for {have}{(isReady ? ", ready" : "")}, box {downloads?.ToString() ?? "none"}");
            return Task.FromResult((OfferAnswer, DownloadsAnswer));
        }

        private sealed class Steps(Person person) : IUpdateProgress
        {
            public CancellationToken Cancelled => default;
            public void Show(string text, double? part, string? detail) { if (person.Seen[^1] != text) person.Seen.Add(text); }
            public Task<bool> IsReady() => Task.FromResult(person.InstallsNow);
            public void Dispose() { }
        }

        public IUpdateProgress Progress(string title)
        {
            Seen.Add(title);
            return new Steps(this);
        }

        public Task Tell(string title, string text)
        {
            Seen.Add($"{title} {text}");
            return Task.CompletedTask;
        }

        public void BringForward() => Seen.Add("forward");

        public string[] Take()
        {
            string[] seen = [.. Seen];
            Seen.Clear();
            return seen;
        }
    }

    private DateTimeOffset now = DateTimeOffset.Now;
    private int quits;

    private Updates Make(Person person, bool hasFeed = true) => new(hasFeed ? Local() : null, Store(), new Preferences(root["preferences.json"]), person, "0.1.0", () => quits++) { Now = () => now };

    private UpdateChoices Choices => new Preferences(root["preferences.json"]).Updates;

    private void Offer(string version)
    {
        web.Files["appcast.xml"] = Feed(Item(version, "a.zip"));
        web.Files["a.zip"] = Archive(version);
    }

    [Fact]
    public Task AsksAtTheSecondStart() => OneThread.Run(async () =>
    {
        web.Files["appcast.xml"] = Feed();
        var person = new Person();
        var first = Make(person);
        _ = first.Start();
        Assert.True(await Wait.Until(() => first.CanCheck));
        first.Stop();
        Assert.Empty(person.Take());
        Assert.Empty(web.Asked);

        // Closed without an answer: again at the next start.
        person.MayCheckAnswer = null;
        var second = Make(person);
        _ = second.Start();
        second.Stop();
        Assert.Equal(["may check?"], person.Take());
        Assert.Null(Choices.Checks);

        person.MayCheckAnswer = (true, true);
        var third = Make(person);
        _ = third.Start();
        Assert.True(await Wait.Until(() => Choices.LastCheck is not null));
        third.Stop();
        Assert.Equal(["may check?"], person.Take());
        Assert.Equal((true, true), (Choices.Checks, Choices.Downloads));

        var fourth = Make(person);
        _ = fourth.Start();
        fourth.Stop();
        Assert.Empty(person.Take());
        Assert.Single(web.Asked);

        var none = Make(person, hasFeed: false);
        await none.Start();
        Assert.False(none.Running || none.CanCheck);
    });

    [Fact]
    public Task Daily() => OneThread.Run(async () =>
    {
        Offer("0.2.0");
        var person = new Person { OfferAnswer = UpdateAnswer.Later };
        var updates = Make(person);
        await updates.LookIfDue();
        Assert.Empty(web.Asked);
        updates.Automatic = true;
        Assert.True(await Wait.Until(() => person.Seen.Count > 0));
        Assert.Equal(["0.2.0 for 0.1.0, box False"], person.Take());
        now += TimeSpan.FromHours(23);
        await updates.LookIfDue();
        Assert.Empty(person.Take());
        now += TimeSpan.FromHours(2);
        person.OfferAnswer = UpdateAnswer.Skip;
        await updates.LookIfDue();
        Assert.Single(person.Take());
        // Skipped: only when the person asks, or with the next version.
        now += TimeSpan.FromDays(2);
        await updates.LookIfDue();
        Assert.Empty(person.Take());
        await updates.Check();
        Assert.Equal(["Checking for updates…", "0.2.0 for 0.1.0, box False"], person.Take());
        Offer("0.3.0");
        now += TimeSpan.FromDays(2);
        await updates.LookIfDue();
        Assert.Equal(["0.3.0 for 0.1.0, box False"], person.Take());
        // By itself it fails without a word, and does not count as a look.
        web.Files.Clear();
        now += TimeSpan.FromDays(2);
        var last = Choices.LastCheck;
        await updates.LookIfDue();
        Assert.Empty(person.Take());
        Assert.Equal(last, Choices.LastCheck);
        await updates.Check();
        Assert.Equal(["Checking for updates…", "Update Error! An error occurred in retrieving update information. Please try again later."], person.Take());
    });

    [Fact]
    public Task ByHand() => OneThread.Run(async () =>
    {
        web.Files["appcast.xml"] = Feed();
        var person = new Person { OfferAnswer = UpdateAnswer.Install };
        var updates = Make(person);
        await updates.Check();
        Assert.Equal(["Checking for updates…", "You’re up to date! somora 0.1.0 is currently the newest version available."], person.Take());
        Offer("0.2.0");
        await updates.Check();
        Assert.Equal(["Checking for updates…", "0.2.0 for 0.1.0, box none", "Updating somora", "Downloading update…", "Extracting update…", "Ready to Install"], person.Take());
        // Closed instead of installed: it waits.
        Assert.Equal(("0.2.0", 0), (Store().Ready?.Version, quits));
        person.OfferAnswer = UpdateAnswer.Skip;
        await updates.Check();
        Assert.Equal(["Checking for updates…", "0.2.0 for 0.1.0, ready, box none"], person.Take());
        Assert.Null(Store().Ready);
    });

    [Fact]
    public Task Silently() => OneThread.Run(async () =>
    {
        Offer("0.2.0");
        new Preferences(root["preferences.json"]).Updates = new(HasStarted: true, Checks: true, Downloads: true);
        var person = new Person { OfferAnswer = UpdateAnswer.Later };
        var updates = Make(person);
        await updates.LookIfDue();
        Assert.Empty(person.Take());
        Assert.Equal("0.2.0", Store().Ready?.Version);
        now += TimeSpan.FromDays(2);
        await updates.LookIfDue();
        Assert.Empty(person.Take());
        Assert.Single(web.Asked, "a.zip");
        // Nobody quits a program in the tray: after a week it is offered.
        now += TimeSpan.FromDays(6);
        await updates.LookIfDue();
        Assert.Equal(["0.2.0 for 0.1.0, ready, box True"], person.Take());
    });

    [Fact]
    public Task NotWhileInUse() => OneThread.Run(async () =>
    {
        Offer("0.2.0");
        var store = Store();
        Write(root["app"], "somora-terminal.exe");
        var person = new Person { OfferAnswer = UpdateAnswer.Install, InstallsNow = true };
        var updates = Make(person);
        using (new FileStream(Path.Combine(root["app"], "somora-terminal.exe"), FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            Assert.True(store.IsInUse);
            await updates.Check();
        }
        Assert.StartsWith("Update Error! Terminals or background commands of agents are still running", person.Take()[^1]);
        Assert.False(store.IsInUse);
        Assert.Equal(0, quits);
        Assert.False(store.Ready!.IsTried);
        // The stand-in for the helper is no program.
        await updates.Check();
        Assert.Equal("Update Error! An error occurred while starting the installer. Please try again later.", person.Take()[^1]);
        Assert.Equal(0, quits);
    });

    // Paths, as people read them

    [Fact]
    public void ShownPaths()
    {
        Assert.Equal(@"C:\Users\ada\Desktop\a.txt", WindowsPaths.Shown(@"C:\Users\ada/Desktop/a.txt"));
        Assert.Equal(@"\\server\share\a", WindowsPaths.Shown("//server/share/a"));
        using var folder = new TestFolder();
        var log = new DeviceLog(folder["Activity"]);
        log.Add(new() { Agent = "ada", Kind = "read", What = @"C:\new\a.txt", Started = DateTimeOffset.Now, Outcome = "5 bytes" });
        Assert.Equal(@"C:\new\a.txt", DeviceLog.Shown(log.Latest()[0].What));
        Assert.Equal(@"echo a\necho b", DeviceLog.Shown(@"echo a\necho b"));
    }
}
