namespace Somora.Core.Platform;

/// <summary>The program in front and its window on top, where keys go.</summary>
public sealed record PersonFocus(int Pid, long? Window);

/// <summary>The person at this machine, as far as somora may know: since when no key, button
/// or movement came from them, and what is in front. Made to be replaced in tests.</summary>
public sealed record PersonInput
{
    /// <summary>Seconds since the last key, button, wheel or movement.</summary>
    public required Func<double> Idle { get; init; }
    /// <summary>The program in front.</summary>
    public required Func<int?> Front { get; init; }
    /// <summary>The window on top at a point of the screen.</summary>
    public required Func<double, double, long?> TopWindow { get; init; }
    /// <summary>Lets go of buttons and modifier keys a stopped hand may have left down.</summary>
    public required Action LetGo { get; init; }
    /// <summary>The program in front and its window on top. Without it, only the program.</summary>
    public Func<PersonFocus?>? Focus { get; init; }
    /// <summary>Seconds since the last click of a button.</summary>
    public Func<double> Clicked { get; init; } = () => double.PositiveInfinity;
    public Func<bool> IsLocked { get; init; } = () => false;
    /// <summary>The system asks the person something on a screen of its own, which no
    /// program sees or reaches (User Account Control).</summary>
    public Func<bool> IsAsked { get; init; } = () => false;
    /// <summary>How long to wait between two looks at whether the person stopped, and how
    /// long at most.</summary>
    public TimeSpan Tick { get; init; } = TimeSpan.FromMilliseconds(250);
    public TimeSpan Patience { get; init; } = TimeSpan.FromSeconds(30);

    public PersonFocus? FocusNow() => Focus is { } focus ? focus() : Front() is { } pid ? new PersonFocus(pid, null) : null;
}

/// <summary>Who draws a window.</summary>
/// <param name="Path">The program's file.</param>
/// <param name="Parent">The process that started it; 0: not known.</param>
public sealed record ScreenProgram(string Path, int Parent)
{
    /// <summary>"notepad"</summary>
    public string Name => NameOf(Path);

    /// <summary>Of a path with either kind of slash, without `.exe`.</summary>
    public static string NameOf(string path)
    {
        var name = path[(path.AsSpan().LastIndexOfAny('/', '\\') + 1)..];
        return name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name[..^4] : name;
    }
}

/// <summary>What the rules for the screen have to know about this machine. What sees and
/// uses the windows is Cua (<see cref="CuaDriver"/>).</summary>
public interface IScreenSystem
{
    PersonInput Person { get; }
    /// <summary>Null when it cannot be told.</summary>
    ScreenProgram? Program(int pid);
    /// <summary>It has more rights than this app, so the system lets nothing of ours use
    /// its windows.</summary>
    bool IsOutOfReach(int pid);
    /// <summary>What opens a file, folder or web address: the program's path or another
    /// name of it; null when nothing does.</summary>
    string? Opener(string target);
    /// <summary>The same picture as JPEG; null when that did not work.</summary>
    byte[]? Jpeg(byte[] picture);
}
