namespace Somora.Core;

// The shapes of DeviceScreen.swift that cross the line or that the host hands on. What
// looks at the screen and uses it is DeviceScreen.cs and DeviceHands.cs.

/// <summary>A window, as agents see it. The other side is `ScreenWindow` in
/// `src/machines/client.ts`.</summary>
public sealed record ScreenWindow(long Id, string App, string Title, bool? Front, bool OnScreen);

/// <param name="Enabled">Only when false.</param>
/// <param name="Shown">Only when true: text that is only shown.</param>
public sealed record ScreenElement(long I, string Role, string? Label = null, string? Value = null, bool? Enabled = null, long? Depth = null, bool? Shown = null);

public sealed record ScreenLook
{
    public sealed record LookedAt(long Id, string App, string Title);
    public sealed record PictureSize(long Width, long Height, string Mime = "image/jpeg");

    public required LookedAt Window { get; init; }
    /// <summary>Counts the looks of one session; an element's address is `&lt;look&gt;.&lt;i&gt;`.</summary>
    public required long Look { get; init; }
    public required IReadOnlyList<ScreenElement> Elements { get; init; }
    public required long Total { get; init; }
    /// <summary>More elements than are listed.</summary>
    public required bool Truncated { get; init; }
    /// <summary>Why the app's description of the window is incomplete, when it is.</summary>
    public string? Incomplete { get; init; }
    public PictureSize? Picture { get; init; }
    public string? NoPicture { get; init; }
}

/// <summary>Who works on the screen: one agent's session, in one of its turns.</summary>
/// <param name="Turn">The turn the server says runs in that session now; null for a look.</param>
public sealed record ScreenWho(string Agent, string Session, string? Turn)
{
    /// <summary>One session's looks and addresses are its own.</summary>
    public string Key => $"{Agent}\n{Session}";
}

/// <summary>One hand on a window, as an agent asked for it.</summary>
public sealed record ScreenAct
{
    /// <summary>click, double_click, right_click, type, set, select, press, scroll, drag, menu</summary>
    public required string Verb { get; init; }
    public required long Window { get; init; }
    /// <summary>An element of a look: "7.12".</summary>
    public string? Element { get; init; }
    /// <summary>A point in the picture of the newest look.</summary>
    public double? X { get; init; }
    public double? Y { get; init; }
    /// <summary>Where a drag ends: an element, or a point.</summary>
    public string? To { get; init; }
    public double? ToX { get; init; }
    public double? ToY { get; init; }
    public string? Text { get; init; }
    public string? Value { get; init; }
    /// <summary>"return", "cmd+s".</summary>
    public string? Keys { get; init; }
    public string? Direction { get; init; }
    public long? Amount { get; init; }
    public IReadOnlyList<string>? Menu { get; init; }
    public bool Front { get; init; }
    public bool Picture { get; init; }
    public long MaxEdge { get; init; }
}

/// <summary>What became of a hand. The other side is `ScreenActed` in
/// `src/machines/client.ts`.</summary>
public sealed record ScreenActed
{
    /// <summary>done: the app shows it. sent: on its way, not known to have
    /// arrived. refused: nothing was sent.</summary>
    public required string Outcome { get; init; }
    /// <summary>Why it was refused or cut short.</summary>
    public string? Why { get; init; }
    /// <summary>For text: how many characters arrived, of how many.</summary>
    public long? Arrived { get; init; }
    public long? Of { get; init; }
    public required bool Front { get; init; }
    public required string App { get; init; }
    /// <summary>The look taken after it; its elements carry its number.</summary>
    public long? Look { get; init; }
    /// <summary>What is new or different since the look it was planned from.</summary>
    public IReadOnlyList<ScreenElement>? Changed { get; init; }
    /// <summary>How many elements of that look are gone.</summary>
    public long? Removed { get; init; }
    /// <summary>The window is gone.</summary>
    public bool? Closed { get; init; }
    /// <summary>Windows of the same program that came up.</summary>
    public IReadOnlyList<ScreenWindow>? Opened { get; init; }
    /// <summary>What a dropdown shows afterwards.</summary>
    public string? Shows { get; init; }
    /// <summary>Typed text the field has not taken as its value yet.</summary>
    public bool? Unfinished { get; init; }
    /// <summary>set: the element does not show the value afterwards; `shows`
    /// says what it shows.</summary>
    public bool? NotShown { get; init; }
    /// <summary>type into an element: Cua writes the element's whole value through UI
    /// Automation, which puts its cursor at the start (Notepad, measured with 0.87.0).</summary>
    public bool? CursorAtStart { get; init; }
    /// <summary>A hand in the background after which the program had the keyboard
    /// focus: "back" when the person's window got it back, "kept" when
    /// that failed.</summary>
    public string? TookFocus { get; init; }
    public ScreenLook.PictureSize? Picture { get; init; }
    public string? Incomplete { get; init; }
}

/// <summary>A program somora opened, and its windows.</summary>
/// <param name="TookFocus">As for a hand: the program took the keyboard focus; "back" or "kept".</param>
public sealed record ScreenOpened(string Outcome, string App, IReadOnlyList<ScreenWindow> Windows, string? TookFocus = null);

/// <summary>The windows here, for agents. Stands between the line and what uses the
/// screen, so that the host can be tested without one. The token ends when
/// the operation is stopped.</summary>
public interface IScreenAccess
{
    Task<IReadOnlyList<ScreenWindow>> Windows(string? app, CancellationToken stopped);
    /// <param name="who">Tells one agent's session from another's.</param>
    Task<(ScreenLook Look, byte[]? Picture)> Look(long window, string? find, bool picture, long maxEdge, string who, CancellationToken stopped);
    /// <summary>A program, a file or a web address, opened in the background.</summary>
    Task<ScreenOpened> Open(string? app, string? file, string? url, ScreenWho who, CancellationToken stopped);
    /// <summary>One hand, with what the window shows afterwards.</summary>
    Task<(ScreenActed Acted, byte[]? Picture)> Act(ScreenAct act, ScreenWho who, CancellationToken stopped);
    /// <summary>That session gives up the screen; with a turn, only if that turn has it.
    /// True when this turn had the screen and let go of it.</summary>
    Task<bool> Release(ScreenWho who, bool ended);
    /// <summary>Access was paused or narrowed: nothing goes on.</summary>
    Task Stop();
    /// <summary>The line is gone: nobody uses the screen through it any more.</summary>
    Task EndControl();
}
