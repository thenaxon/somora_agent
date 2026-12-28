using System.Diagnostics;
using System.Runtime.Versioning;
using Somora.Core.Platform;
using Somora.Core.Platform.Windows;

namespace Somora.Core.Tests;

/// <summary>What Windows itself says about windows and the person, and the real Cua Driver
/// with a window of the test's own.</summary>
[SupportedOSPlatform("windows")]
[Collection(OneAtATime.Name)]
public class WindowsScreenTests
{
    /// <summary>Where the build of the app has put it.</summary>
    internal static string? CuaProgram { get; } = Find();

    private static string? Find()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder is not null; folder = folder.Parent)
        {
            var tools = Path.Combine(folder.FullName, "Tools");
            // The newest, when an older one is still there from before.
            if (File.Exists(Path.Combine(folder.FullName, "Somora.slnx"))) return Directory.Exists(tools) ? Directory.EnumerateFiles(tools, "cua-driver.exe", SearchOption.AllDirectories).OrderByDescending(VersionOf).FirstOrDefault() : null;
        }
        return null;
    }

    private static Version VersionOf(string program) =>
        Version.TryParse(System.Text.RegularExpressions.Regex.Match(program, @"cua-driver-rs-(\d+\.\d+\.\d+)").Groups[1].Value, out var version) ? version : new Version(0, 0);

    [WindowsFact]
    public void Programs()
    {
        var system = new WindowsScreen();
        var own = system.Program(Environment.ProcessId);
        Assert.Equal(Environment.ProcessPath, own?.Path, ignoreCase: true);
        Assert.NotEqual(0, own!.Parent);
        Assert.False(system.IsOutOfReach(Environment.ProcessId));
        Assert.Null(system.Program(99_999_999));
        Assert.Null(system.Program(0));
    }

    [WindowsFact]
    public void Openers()
    {
        using var folder = new TestFolder();
        var system = new WindowsScreen();
        Assert.Equal("explorer.exe", system.Opener(folder.Path));
        Assert.Null(system.Opener(folder["a.nothing-opens-this"]));
        Assert.Null(system.Opener(folder["without"]));
        Assert.NotNull(system.Opener(folder["a.txt"]));
        // A program opens itself, so that somora's own is noticed.
        Assert.Equal(folder["Somora.exe"], system.Opener(folder["Somora.exe"]));
    }

    [WindowsFact]
    public void ThePerson()
    {
        var person = new WindowsScreen().Person;
        Assert.True(person.Idle() >= 0);
        Assert.True(person.Clicked() >= 0);
        // Whatever they say on this PC: they answer.
        _ = (person.IsLocked(), person.IsAsked(), person.FocusNow(), person.Front(), person.TopWindow(10, 10));
    }

    [WindowsFact]
    public void PicturesAsJpeg()
    {
        // One red pixel.
        var png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==");
        var jpeg = new WindowsScreen().Jpeg(png);
        Assert.NotNull(jpeg);
        Assert.Equal([0xFF, 0xD8, 0xFF], jpeg[..3]);
        Assert.Equal([0xFF, 0xD9], jpeg[^2..]);
        Assert.Null(new WindowsScreen().Jpeg("no picture"u8.ToArray()));
    }

    private const string Form = """
        Add-Type -AssemblyName System.Windows.Forms
        $form = New-Object Windows.Forms.Form -Property @{ Text = 'somora test window'; Width = 420; Height = 260; TopMost = $true }
        $text = New-Object Windows.Forms.TextBox -Property @{ AccessibleName = 'Title'; Left = 20; Top = 20; Width = 300 }
        $check = New-Object Windows.Forms.CheckBox -Property @{ Text = 'Keep'; Left = 20; Top = 60 }
        $button = New-Object Windows.Forms.Button -Property @{ Text = 'Save'; Left = 20; Top = 100 }
        $button.Add_Click({ $button.Text = 'Saved' })
        $form.Controls.AddRange(@($text, $check, $button))
        [void] $form.ShowDialog()
        """;

    /// <summary>The way an agent goes: windows, a look with a picture, a value, typing, a click on
    /// an element, one at a point, and the stop.</summary>
    [DesktopFact]
    public async Task LooksAndUses()
    {
        using var folder = new TestFolder();
        File.WriteAllText(folder["form.ps1"], Form);
        using var form = Process.Start(new ProcessStartInfo("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", folder["form.ps1"]]) { CreateNoWindow = true })!;
        // The person's own input is left out of it, or a hand on the mouse fails the test.
        var system = new WindowsScreen();
        var person = system.Person with { Idle = () => 100, Clicked = () => double.PositiveInfinity };
        var screen = new DeviceScreen(new CuaDriver(CuaProgram!, "ai.somora.test"), person, system);
        var who = new ScreenWho("ada", "main", "t1");
        try
        {
            ScreenWindow? window = null;
            for (var tries = 0; window is null && tries < 40; tries++)
            {
                await Task.Delay(250);
                window = (await screen.Windows(null, default)).FirstOrDefault(w => w.Title == "somora test window");
            }
            Assert.NotNull(window);
            var (look, picture) = await screen.Look(window.Id, null, true, 800, who.Key, default);
            Assert.Equal([0xFF, 0xD8], picture![..2]);
            Assert.True(look.Picture is { Width: > 100, Height: > 100, Mime: "image/jpeg" });
            string At(string label) => $"{look.Look}.{look.Elements.First(e => e.Label == label && e.Shown is null).I}";
            async Task<ScreenActed> Do(ScreenAct act)
            {
                var (acted, _) = await screen.Act(act, who, default);
                (look, _) = await screen.Look(window.Id, null, true, 800, who.Key, default);
                return acted;
            }

            Assert.Equal("done", (await Do(new() { Verb = "set", Window = window.Id, Element = At("Title"), Value = "Lunch" })).Outcome);
            Assert.NotEqual("refused", (await Do(new() { Verb = "type", Window = window.Id, Element = At("Title"), Text = " with Bea" })).Outcome);
            Assert.Contains("with Bea", look.Elements.First(e => e.Label == "Title").Value, StringComparison.Ordinal);
            Assert.Equal("0", look.Elements.First(e => e.Label == "Keep").Value);
            await Do(new() { Verb = "click", Window = window.Id, Element = At("Keep") });
            Assert.Equal("1", look.Elements.First(e => e.Label == "Keep").Value);

            // Into the picture: the button's middle, measured from the window's frame, comes
            // out right whatever the scale of the screen.
            var window2 = (await screen.Cua.Windows()).First(w => w.Id == window.Id);
            var seen = await screen.Cua.LookAt(window2, null, true, 800, "test");
            var button = seen.Elements.First(e => e.Label == "Save").Frame!.Value.Middle;
            var perPoint = seen.Width / seen.Bounds!.Value.Width;
            var clicked = await Do(new() { Verb = "click", Window = window.Id, X = (button.X - seen.Bounds.Value.X) * perPoint, Y = (button.Y - seen.Bounds.Value.Y) * perPoint, Front = true });
            Assert.NotEqual("refused", clicked.Outcome);
            Assert.Contains(look.Elements, e => e.Label == "Saved");
            await screen.Stop();
            await screen.Cua.Gone();
            Assert.False(await screen.Cua.IsRunning);
        }
        finally
        {
            await screen.Stop();
            if (!form.HasExited) form.Kill();
        }
    }
}
