using System.Diagnostics;

namespace Somora.Core.Tests;

public sealed class DeviceFileAccess : IDisposable
{
    private readonly TestFolder root = new();
    public void Dispose() => root.Dispose();

    private static string? Code(Action work)
    {
        try { work(); } catch (DeviceFailure e) { return e.Code; }
        return null;
    }

    private static void Write(string path, string content, string mode, long? permissions = null, Action? check = null) =>
        DeviceFiles.Write(path, System.Text.Encoding.UTF8.GetBytes(content), mode, permissions, check);

    [DeviceFact]
    public async Task Writing()
    {
        await Task.Yield();
        var file = root["a.txt"];
        Write(file, "one\n", "create");
        Assert.Equal("EEXIST", Code(() => Write(file, "", "create")));
        Write(file, "two\n", "append");
        Assert.Equal("one\ntwo\n", File.ReadAllText(file));
        // Replacing keeps the rights it is told and follows a link.
        File.CreateSymbolicLink(root["link"], "a.txt");
        Write(root["link"], "three", "replace", 0b110_100_000);
        Assert.Equal("three", File.ReadAllText(file));
        Assert.Equal(0b110_100_000, DeviceFiles.About(file).Mode & 0x1FF);
        Write(file, "three", "replace");
        Assert.Equal(0b110_100_000, DeviceFiles.About(file).Mode & 0x1FF);
        Assert.Equal(["a.txt", "link"], DeviceFiles.List(root.Path).Select(e => e.Name).Order());
        Assert.Equal(file, DeviceFiles.Resolve(root["link"]));
        Assert.Equal("bad-mode", Code(() => Write(file, "", "")));
    }

    /// <summary>The server reads type, size and time out of these.</summary>
    [DeviceFact]
    public async Task About()
    {
        await Task.Yield();
        File.WriteAllText(root["a"], "12345");
        File.SetLastWriteTimeUtc(root["a"], DateTimeOffset.FromUnixTimeSeconds(1_700_000_000).UtcDateTime);
        File.CreateSymbolicLink(root["link"], "a");
        var about = DeviceFiles.About(root["link"]);
        Assert.Equal((5, 1_700_000_000, true, false), (about.Size, about.Mtime, about.IsFile, about.IsFolder));
        Assert.True(DeviceFiles.About(root.Path).IsFolder);
        // In a list a link is a link.
        Assert.Equal(0xA000, DeviceFiles.List(root.Path).Single(e => e.Name == "link").Mode & 0xF000);
    }

    /// <summary>The person paused while the system held the call.</summary>
    [DeviceFact]
    public async Task NoLongerWanted()
    {
        await Task.Yield();
        var file = root["a.txt"];
        File.WriteAllText(file, "old");
        static void Over() => throw new DeviceFailure("stopped");
        Assert.Equal("stopped", Code(() => Write(file, "new", "replace", check: Over)));
        Assert.Equal("stopped", Code(() => Write(file, "new", "append", check: Over)));
        Assert.Equal("stopped", Code(() => Write(root["b"], "new", "create", check: Over)));
        Assert.Equal("stopped", Code(() => DeviceFiles.MakeFolder(root["c"], Over)));
        Assert.Equal("old", File.ReadAllText(file));
        Assert.Equal(["a.txt"], DeviceFiles.List(root.Path).Select(e => e.Name));
    }

    [DeviceFact]
    public async Task Problems()
    {
        Assert.Equal("ENOENT", Code(() => DeviceFiles.About(root["none"])));
        Assert.Equal("ENOENT", Code(() => DeviceFiles.Resolve(root["none"])));
        Assert.Equal("EISDIR", Code(() => DeviceFiles.OpenForReading(root.Path)));
        Assert.Equal("bad-path", Code(() => DeviceFiles.About("relative")));
        Assert.Equal("bad-path", Code(() => DeviceFiles.About(root["a\0b"])));
        using (var made = Process.Start("mkfifo", root["pipe"])) await made.WaitForExitAsync();
        Assert.Equal("not-a-file", Code(() => DeviceFiles.OpenForReading(root["pipe"])));
        Assert.Equal("not-a-file", Code(() => Write(root["pipe"], "", "replace")));
        File.CreateSymbolicLink(root["dead"], root["nowhere"]);
        foreach (var dead in new[] { root["dead"], root["dead"] + "/", root["dead/x"] }) Assert.Equal("ENOENT", Code(() => Write(dead, "", "replace")));
        DeviceFiles.MakeFolder(root["x/y/z"]);
        DeviceFiles.MakeFolder(root["x/y/z"]);
        Assert.Equal(root["x/y/z"], DeviceFiles.Resolve(root["x/y/z"]));
        File.WriteAllText(root["file"], "");
        Assert.Equal("EEXIST", Code(() => DeviceFiles.MakeFolder(root["file"])));
        Assert.Equal("ENOTDIR", Code(() => DeviceFiles.List(root["file"])));
        // With the path as it was asked for, and the system's words.
        Assert.Equal($"No such file or directory: {root["x/../none"]}", Assert.Throws<DeviceFailure>(() => DeviceFiles.About(root["x/../none"])).Message);
    }

    /// <summary>What is not there yet stands behind what is.</summary>
    [DeviceFact]
    public async Task Settling()
    {
        await Task.Yield();
        Directory.CreateDirectory(root["real"]);
        File.CreateSymbolicLink(root["link"], "real");
        Assert.Equal(root["real/a/b"], DeviceFiles.Settle(root["link/a/b"]));
        Assert.Equal(root["real/a/b"], DeviceFiles.Settle(root["link//a//b/"]));
        Assert.Equal(root["a"], DeviceFiles.Settle(root["link/../a"]));
        Assert.Equal("/none-of-this", DeviceFiles.Settle("/none-of-this"));
        // Up from what does not exist could lead anywhere.
        foreach (var path in new[] { root["none/../a"], root["none/."], root["none/.."] }) Assert.Equal("ENOENT", Code(() => DeviceFiles.Settle(path)));
    }

    /// <summary>The keys and the level stand in folders named after the app.</summary>
    [DeviceFact]
    public async Task OwnFolders()
    {
        await Task.Yield();
        var own = root[DeviceFiles.Own + ".debug"];
        foreach (var path in new[] { own, root["x"] }) Directory.CreateDirectory(path);
        File.WriteAllText(Path.Combine(own, "keys.json"), "secret");
        File.CreateSymbolicLink(root["innocent"], own);
        foreach (var path in new[] { $"{own}/keys.json", root["AI.Somora.WINDOWS.debug/keys.json"], root["innocent/keys.json"], root["x/../innocent/keys.json"], root["innocent/new.json"] })
        {
            Assert.Equal("app-files", Code(() => DeviceFiles.OpenForReading(path)));
            Assert.Equal("app-files", Code(() => Write(path, "", "replace")));
        }
        Assert.Equal("app-files", Code(() => DeviceFiles.List(root["innocent"])));
        Assert.Equal("app-files", Code(() => DeviceFiles.About($"/home/ada/{DeviceFiles.Own}.plist")));
        Assert.False(DeviceFiles.IsOwn("/home/ada/my-ai.somora.windows"));
    }

    [Fact]
    public void SearchTakesNoForeignOptions()
    {
        static DeviceRequest Request(string rest) => ((ServerMessage.Open)ServerMessage.Parse($$"""{"t":"open","id":1,"op":"search","agent":"a",{{rest}}}""")).Request;
        Assert.Equal(["--no-config", "--no-messages", "--no-require-git", "--json", "--max-count=7", "--context=5", "--glob=--pre=sh", "--regexp=--pre=sh", $"--iglob=!**/{DeviceFiles.Own}*", "--", "/x"],
            DeviceFiles.SearchArguments(Request("\"pattern\":\"--pre=sh\",\"include\":\"--pre=sh\",\"limit\":7,\"context\":99"), "/x"));
        Assert.Contains("--files", DeviceFiles.SearchArguments(Request("\"path\":\"/y\""), "/y"));
        Assert.Equal(["--files-with-matches", "--ignore-case"], DeviceFiles.SearchArguments(Request("\"pattern\":\"x\",\"filesOnly\":true,\"caseInsensitive\":true,\"limit\":0"), "/y").Where(a => a is "--files-with-matches" or "--ignore-case" or "--json"));
    }
}
