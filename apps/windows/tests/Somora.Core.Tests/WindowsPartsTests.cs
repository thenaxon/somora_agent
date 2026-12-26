using System.Text;
using Somora.Core.Platform;
using Somora.Core.Platform.Windows;
using Somora.Terminal;

namespace Somora.Core.Tests;

/// <summary>What of the Windows side is only texts and numbers, checked everywhere.</summary>
[Collection(OneAtATime.Name)]
public class WindowsParts
{
    [Theory]
    [InlineData(@"C:\Users\ada\a.txt", true)]
    // As the server joins it: the home and a relative path.
    [InlineData(@"C:\Users\ada/notes/a b.txt", true)]
    [InlineData(@"\\nas\share\a.txt", true)]
    [InlineData(@"C:\Users\ada\a.txt:hidden", false)]
    [InlineData(@"C:\Users\ada\AppData\Local\ai.somora.windows::$INDEX_ALLOCATION\device.json", false)]
    [InlineData(@"C:\Users\ada/C:/Windows", false)]
    [InlineData(@"\\?\C:\Users\ada\a.txt", false)]
    [InlineData(@"\\.\C:\Users\ada\a.txt", false)]
    [InlineData("//./pipe/somora", false)]
    [InlineData("//?/C:/a", false)]
    [InlineData(@"\??\C:\a", false)]
    public void PlainPaths(string path, bool isPlain) => Assert.Equal(isPlain, WindowsPaths.IsPlain(path));

    [Fact]
    public void Spellings()
    {
        Assert.Equal(@"C:\a\b", WindowsPaths.Usual(@"\\?\C:\a\b"));
        Assert.Equal(@"\\nas\share\b", WindowsPaths.Usual(@"\\?\UNC\nas\share\b"));
        Assert.Equal(@"\\?\Volume{1-2}\b", WindowsPaths.Usual(@"\\?\Volume{1-2}\b"));
        Assert.Equal(@"C:\a", WindowsPaths.Long(@"C:\a"));
        var name = new string('n', 250);
        Assert.Equal($@"\\?\C:\{name}", WindowsPaths.Long($@"C:\{name}"));
        Assert.Equal($@"\\?\UNC\nas\share\{name}", WindowsPaths.Long($@"\\nas\share\{name}"));
        Assert.Equal($@"\\?\C:\{name}", WindowsPaths.Long($@"\\?\C:\{name}"));
    }

    [Fact]
    public void ModesAndTimes()
    {
        Assert.Equal(Convert.ToInt32("100666", 8), WindowsPaths.Mode(0x20, 0));
        Assert.Equal(Convert.ToInt32("100444", 8), WindowsPaths.Mode(0x21, 0));
        Assert.Equal(Convert.ToInt32("40777", 8), WindowsPaths.Mode(0x11, 0));
        Assert.Equal(Convert.ToInt32("120777", 8), WindowsPaths.Mode(0x410, 0xA0000003));
        Assert.Equal(Convert.ToInt32("120777", 8), WindowsPaths.Mode(0x400, 0xA000000C));
        // A file that OneDrive holds is a file.
        Assert.Equal(Convert.ToInt32("100666", 8), WindowsPaths.Mode(0x400, 0x9000001A));
        var at = new DateTime(2026, 12, 25, 1, 2, 3, DateTimeKind.Utc);
        var time = at.ToFileTimeUtc();
        Assert.Equal(new DateTimeOffset(at).ToUnixTimeSeconds(), WindowsPaths.Seconds((uint)time, (uint)(time >> 32)));
        Assert.Equal(("ENOENT", "No such file or directory"), WindowsPaths.Problem(3));
        Assert.Equal(("E1234", null), WindowsPaths.Problem(1234));
    }

    [Fact]
    public void CommandLines()
    {
        // The examples of Microsoft's page about CommandLineToArgvW, the other way around.
        Assert.Equal("""  "C:\Program Files\x.exe" abc d e  """.Trim(), CommandLine.Of(@"C:\Program Files\x.exe", ["abc", "d", "e"]));
        Assert.Equal("""  "x" "a b" "" "a\"b" "a\\\"b" c:\d\  """.Trim(), CommandLine.Of("x", ["a b", "", "a\"b", "a\\\"b", @"c:\d\"]));
        Assert.Equal("""  "x" "a b\\"  """.Trim(), CommandLine.Of("x", ["a b\\"]));
        Assert.Equal("""  "x" "a\\b c"  """.Trim(), CommandLine.Of("x", [@"a\\b c"]));
        Assert.Equal("a=1\0B=2\0c=3\0\0", CommandLine.Block(new Dictionary<string, string> { ["c"] = "3", ["B"] = "2", ["a"] = "1" }));

        var arguments = PowerShell.Arguments("Get-Date # now");
        Assert.Equal(["-NoProfile", "-Command"], arguments.Take(2));
        var lines = arguments[2].Split('\n');
        Assert.Equal(3, lines.Length);
        Assert.Contains("UTF8Encoding", lines[0]);
        Assert.Equal("Get-Date # now", lines[1]);
        Assert.StartsWith("if (-not $?)", lines[2], StringComparison.Ordinal);
    }

    /// <summary>As Windows hands the tables out: a BIOS table with two texts, one without
    /// any, then the system's.</summary>
    private static byte[] Firmware(byte[] uuid, byte length = 27)
    {
        byte[] bios = [0, 6, 0, 0, 1, 2, .. "Maker\0"u8, .. "1.0\0"u8, 0];
        byte[] none = [32, 4, 1, 0, 0, 0];
        byte[] system = [1, length, 2, 0, 1, 2, 3, 4, .. uuid, 6, 5, 6, .. "Maker\0"u8, 0];
        byte[] end = [127, 4, 3, 0, 0, 0];
        byte[] tables = [.. bios, .. none, .. system, .. end];
        return [0, 3, 3, 0, .. BitConverter.GetBytes(tables.Length), .. tables];
    }

    [Fact]
    public void HardwareNumbers()
    {
        byte[] uuid = [0x33, 0x22, 0x11, 0x00, 0x55, 0x44, 0x77, 0x66, 0x88, 0x99, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF];
        // The first three parts are the other way around, as Windows shows it.
        Assert.Equal("00112233-4455-6677-8899-AABBCCDDEEFF", Smbios.Uuid(Firmware(uuid)));
        Assert.Null(Smbios.Uuid([]));
        Assert.Null(Smbios.Uuid(Firmware(uuid)[..40]));
        Assert.Null(Smbios.Uuid(Firmware(uuid, length: 8)));
        for (var cut = 0; cut < 80; cut++) _ = Smbios.Uuid(Firmware(uuid).AsSpan(0, Math.Min(cut, Firmware(uuid).Length)));

        Assert.Equal("00112233-4455-6677-8899-AABBCCDDEEFF", Smbios.Choose("00112233-4455-6677-8899-AABBCCDDEEFF", "guid", "PC"));
        Assert.Equal("guid", Smbios.Choose("00000000-0000-0000-0000-000000000000", "guid", "PC"));
        Assert.Equal("guid", Smbios.Choose("FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF", "guid", "PC"));
        Assert.Equal("guid", Smbios.Choose(null, "guid", "PC"));
        Assert.Equal("PC", Smbios.Choose(null, null, "PC"));
    }

    [Fact]
    public void TheNumberStays()
    {
        using var folder = new TestFolder();
        var path = folder["machine.json"];
        var now = "first";
        Assert.Equal("first", new MachineNumber(path, () => now).Value());
        now = "second";
        Assert.Equal("first", new MachineNumber(path, () => now).Value());
        // Not kept is as bad as another one.
        File.WriteAllText(folder["file"], "");
        Assert.ThrowsAny<Exception>(() => new MachineNumber(Path.Combine(folder["file"], "machine.json"), () => now).Value());
    }

    [DeviceFact]
    public async Task AroundABackgroundCommand()
    {
        using var folder = new TestFolder();
        var exit = folder["a.exit"];
        await Task.Run(() => Assert.Equal(7, Background.Run(exit, "/bin/sh", ["-c", "exit 7"])));
        Assert.Equal("7", File.ReadAllText(exit));
        await Task.Run(() => Assert.Equal(127, Background.Run(exit, folder["missing"], [])));
        Assert.Equal("127", File.ReadAllText(exit));
        Assert.Equal([exit], Directory.GetFiles(folder.Path));
    }
}
