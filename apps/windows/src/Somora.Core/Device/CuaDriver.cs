using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Somora.Core;

/// <summary>Cua Driver, which sees and uses the windows here for agents. The only place in
/// the app that knows it: what goes in and out of here is in somora's terms. A newer Cua
/// changes this file and nothing else.
///
/// It runs as a child of the app (`mcp --direct --embedded`), spoken to in MCP: JSON-RPC,
/// one message a line, over two pipes. Nobody else can reach it. It starts when first needed
/// and ends after ten minutes without use, when asked to, and by itself when the app is
/// gone.</summary>
internal sealed partial class CuaDriver
{
    public sealed class Failure(string text) : Exception(text);

    /// <summary>A window as Cua lists it.</summary>
    /// <param name="Order">Larger is nearer the front; null when not known.</param>
    /// <param name="IsSystemMark">Something the system draws itself, such as the sign that the
    /// screen is being shared. Cua names none on Windows.</param>
    /// <param name="Bounds">Where it is, in the screen's pixels from the top left.</param>
    public sealed record Window(long Id, int Pid, string App, string Title, bool IsOnScreen, long? Order, bool HasSize, bool IsSystemMark, Rect Bounds = default);

    public readonly record struct Rect(double X, double Y, double Width, double Height)
    {
        public Point Middle => new(X + Width / 2, Y + Height / 2);
    }

    public sealed record Element
    {
        public required long Index { get; init; }
        public required string Role { get; init; }
        public string? Label { get; init; }
        public string? Value { get; init; }
        public bool IsEnabled { get; init; } = true;
        public long Depth { get; init; }
        public long? Parent { get; init; }
        /// <summary>Text only shown: it cannot be used.</summary>
        public bool IsShown { get; init; }
        public double Top { get; init; }
        public double Left { get; init; }
        public double Width { get; init; }
        public double Height { get; init; }
        /// <summary>Part of a web page in the window.</summary>
        public bool InWeb { get; init; }
        public bool IsPassword { get; init; }
        public Rect? Frame => Width > 0 && Height > 0 ? new Rect(Left, Top, Width, Height) : null;
    }

    public sealed record Look
    {
        public required string Title { get; init; }
        public required IReadOnlyList<Element> Elements { get; init; }
        public long Total { get; init; }
        public bool IsTruncated { get; init; }
        public byte[]? Picture { get; init; }
        public string Mime { get; init; } = "image/jpeg";
        public long Width { get; init; }
        public long Height { get; init; }
        /// <summary>Why Cua saw less than it should, in its words.</summary>
        public string? Degraded { get; init; }
        /// <summary>Why there is no picture: `px_window_not_found`, `px_capture_unavailable`,
        /// `minimized` …</summary>
        public string? PictureError { get; init; }
        /// <summary>Why the list stopped early: `node_budget` (more elements than asked for),
        /// `timeout`, `app_lookup_timeout`, `app_unresponsive`.</summary>
        public string? CutShort { get; init; }
        /// <summary>What an element is called in this look, for a hand to use it.</summary>
        public string? Snapshot { get; init; }
        /// <summary>Where the window was, in the screen's pixels.</summary>
        public Rect? Bounds { get; init; }
        /// <summary>The run of Cua that made it; its addresses mean nothing to another.</summary>
        public int Run { get; init; }
        /// <summary>The whole window was described, in time.</summary>
        public bool IsComplete => !IsTruncated && CutShort is null;
    }

    /// <summary>One element of one look, as a hand names it.</summary>
    public sealed record Token(string Snapshot, long Row)
    {
        public string Text => string.Create(CultureInfo.InvariantCulture, $"{Snapshot}:{Row}");
    }

    /// <summary>A point in the window, in pixels of Cua's last picture of it; or on the screen.</summary>
    public readonly record struct Point(double X, double Y);

    public enum Effect
    {
        /// <summary>The app read the result back.</summary>
        Confirmed,
        /// <summary>Some of it arrived.</summary>
        Partial,
        /// <summary>Sent; nothing says whether it arrived.</summary>
        Unverifiable,
        /// <summary>Sent; nothing seems to have changed.</summary>
        SuspectedNoop,
        /// <summary>Nothing was sent.</summary>
        Refused,
    }

    /// <summary>What became of a hand, in somora's terms.</summary>
    /// <param name="Code">Why, when refused or cut short: Cua's code.</param>
    /// <param name="Delivered">How many characters arrived, when it says.</param>
    /// <param name="Committed">For text: whether the field took it as its value.</param>
    public sealed record Outcome(Effect Effect, string? Code = null, long? Delivered = null, string? Committed = null, bool IsFront = false);

    /// <summary>The program it started, and its windows.</summary>
    /// <param name="Pid">0 when Windows handed the work to a program that ran already.</param>
    public sealed record Launched(int Pid, IReadOnlyList<Window> Windows, bool IsRunning);

    /// <summary>A program to start: by its file, by the id of a packaged app, or by name.</summary>
    public enum ProgramKind { Path, PackagedApp, Name }

    /// <summary>The code of a hand that went to a program with more rights than Cua has.</summary>
    public const string OutOfReach = "elevated";

    private static readonly TimeSpan idleLimit = TimeSpan.FromSeconds(600);
    /// <summary>More waiting than this, and Cua is stuck rather than busy.</summary>
    private const int MostWaiting = 8;

    /// <summary>Set when agents were stopped: a hand that had not reached Cua sends nothing
    /// (DeviceScreen.Guarded).</summary>
    public static readonly AsyncLocal<Flag?> Halt = new();
    /// <summary>The session label of the agent's session a hand is for (DeviceScreen.Session).</summary>
    public static readonly AsyncLocal<string?> Session = new();

    private readonly Actor actor = new();
    private readonly string program;
    private readonly string hostBundle;
    private readonly TimeSpan answerLimit;
    private readonly Func<byte[], byte[]?> jpeg;
    private Child? child;
    /// <summary>Started, not yet greeted.</summary>
    private Child? launching;
    /// <summary>Counts the runs of Cua; a request's number counts across all of them.</summary>
    private int runs;
    /// <summary>Runs that were ended and may not have exited yet.</summary>
    private readonly List<Child> ending = [];
    private long next;
    private readonly Dictionary<long, Waiting> waiting = [];
    private (int Run, Task<Child> Task)? starting;
    private CancellationTokenSource? idle;

    /// <param name="program">The cua-driver beside the app.</param>
    /// <param name="hostBundle">Whom it works for, the app.</param>
    /// <param name="answerLimit">How long one answer may take before this run of Cua counts as
    /// stuck; shorter only in tests.</param>
    /// <param name="jpeg">Makes a JPEG of Cua's pictures, which are PNG on Windows.</param>
    public CuaDriver(string program, string hostBundle, TimeSpan? answerLimit = null, Func<byte[], byte[]?>? jpeg = null)
    {
        this.program = program;
        this.hostBundle = hostBundle;
        this.answerLimit = answerLimit ?? TimeSpan.FromSeconds(25);
        this.jpeg = jpeg ?? Platform.DevicePlatform.Current.Screen.Jpeg;
    }

    public Task<bool> IsRunning => actor.Get(() => child?.IsAlive ?? false);

    /// <summary>The run of Cua now, if one runs.</summary>
    public Task<int?> Run => actor.Get(() => child is { IsRetired: false } now ? now.Run : (int?)null);

    // MARK: In somora's terms

    /// <summary>All windows, of every program, as Cua sees them.</summary>
    public async Task<IReadOnlyList<Window>> Windows(CancellationToken stopped = default)
    {
        var result = await Call("list_windows", new() { ["on_screen_only"] = false }, stopped: stopped).ConfigureAwait(false);
        // Not Cua's text in its place: it names every window, also those of the system.
        if (Part(result, "structuredContent") is not { } state || Items(state, "windows") is not { } list) throw new Failure("Cua gave no list of windows.");
        return [.. list.Select(w => WindowOf(w, null)).OfType<Window>()];
    }

    private static Window? WindowOf(JsonElement w, int? owner)
    {
        if (Whole(w, "window_id") is not { } id || (Whole(w, "pid") ?? owner) is not { } pid) return null;
        var bounds = Part(w, "bounds") is { } b ? RectOf(b) : default;
        var title = Json.Text(w, "title") ?? "";
        return new Window(id, (int)pid, AppName(Json.Text(w, "app_name") ?? "", title), title, Truth(w, "is_on_screen") ?? false, Whole(w, "z_index"),
            bounds is { Width: > 1, Height: > 1 }, Json.Text(w, "kind") is not null, bounds);
    }

    /// <summary>Windows' programs are known by their files. Apps from the Store have their
    /// windows from one program of Windows for all of them; there the title says which.</summary>
    public static string AppName(string file, string title)
    {
        var name = Platform.ScreenProgram.NameOf(file);
        return name.Equals("ApplicationFrameHost", StringComparison.OrdinalIgnoreCase) && title.Length > 0 ? title : name;
    }

    /// <summary>One window: its elements and, when wanted, a picture whose longest side is at
    /// most `maxEdge` (0: as it is). `session` keeps the numbers of one agent's session apart
    /// from another's.</summary>
    public async Task<Look> LookAt(Window window, string? find, bool picture, long maxEdge, string session, CancellationToken stopped = default)
    {
        // JPEG from Cua, as on a Mac (on Windows since Cua 0.86). A PNG, from an older one, is
        // still made JPEG here.
        var arguments = new Dictionary<string, object?>
        {
            ["pid"] = window.Pid, ["window_id"] = window.Id, ["tree_format"] = "elements", ["max_elements"] = 250,
            ["include_screenshot"] = picture, ["screenshot_format"] = "jpeg", ["max_image_dimension"] = Math.Max(0, maxEdge), ["session"] = session,
        };
        if (!string.IsNullOrEmpty(find)) arguments["query"] = find;
        var (result, run) = await Called("get_window_state", arguments, false, stopped).ConfigureAwait(false);
        if (Part(result, "structuredContent") is not { } state) throw new Failure("Cua gave no answer about the window.");
        var elements = (Items(state, "elements") ?? []).Select(e => ElementOf(e, isShown: false)).OfType<Element>().ToList();
        var shown = (Items(state, "observations") ?? []).Select(e => ElementOf(e, isShown: true)).OfType<Element>().ToList();
        var cutObservations = Truth(state, "observations_truncated") ?? false;
        var (image, mime) = Picture(result);
        return new Look
        {
            Title = Json.Text(state, "window_title") ?? window.Title,
            Elements = InOrder(elements, shown),
            Total = Whole(state, "total_element_count") ?? elements.Count,
            IsTruncated = (Truth(state, "truncated") ?? false) || cutObservations,
            Picture = image,
            Mime = mime,
            Width = Whole(state, "screenshot_width") ?? 0,
            Height = Whole(state, "screenshot_height") ?? 0,
            Degraded = Json.Text(state, "degraded_reason"),
            PictureError = PictureProblem(state),
            CutShort = Json.Text(state, "truncation_reason") ?? (cutObservations ? "node_budget" : null),
            Snapshot = Json.Text(state, "snapshot_id"),
            Bounds = Part(state, "window_bounds") is { } bounds ? RectOf(bounds) : null,
            Run = run,
        };
    }

    private (byte[]?, string) Picture(JsonElement result)
    {
        var data = (Items(result, "content") ?? []).Where(c => Json.Text(c, "type") == "image").Select(c => Json.Text(c, "data")).FirstOrDefault();
        if (data is null) return (null, "image/jpeg");
        byte[] picture;
        try { picture = Convert.FromBase64String(data); }
        catch (FormatException) { return (null, "image/jpeg"); }
        if (!picture.AsSpan().StartsWith((ReadOnlySpan<byte>)[0x89, 0x50, 0x4E, 0x47])) return (picture, "image/jpeg");
        return jpeg(picture) is { } smaller ? (smaller, "image/jpeg") : (picture, "image/png");
    }

    /// <summary>On a Mac an object with a code; on Windows a sentence.</summary>
    private static string? PictureProblem(JsonElement state)
    {
        if (Part(state, "screenshot_error") is { } error) return Json.Text(error, "code");
        return Json.Text(state, "screenshot_error") switch
        {
            null => null,
            var text when text.Contains("minimized", StringComparison.OrdinalIgnoreCase) => "minimized",
            _ => "px_capture_unavailable",
        };
    }

    // MARK: Hands

    /// <summary>A press with a mouse button, once or twice, on an element or at a point.
    /// `front`: the window comes forward for it and goes back.</summary>
    public Task<Outcome> Press(Window window, Token? element, Point? point, string button = "left", int count = 1, bool front = false)
    {
        var arguments = Target(window, element, point, front);
        // One tool for every press since Cua 0.86.
        if (button != "left") arguments["button"] = button;
        if (count != 1) arguments["count"] = count;
        return Hand("click", arguments, front);
    }

    /// <summary>Text where the element is, or where the window has its focus.</summary>
    public Task<Outcome> Type(Window window, Token? element, Point? point, string text, bool front)
    {
        var arguments = Target(window, element, point, front);
        arguments["text"] = text;
        // Exactly as given: Cua would drop what looks like closing tags at the end.
        arguments["literal"] = true;
        return Hand("type_text", arguments, front);
    }

    /// <summary>An element's whole value: a text field's text, a slider's value, a dropdown's
    /// choice.</summary>
    public Task<Outcome> Set(Window window, Token element, string value) =>
        Hand("set_value", new() { ["element_token"] = element.Text, ["pid"] = window.Pid, ["value"] = value }, false);

    /// <summary>One key, with modifiers or without: "return", "ctrl+s".</summary>
    public Task<Outcome> Key(Window window, Token? element, string key, IReadOnlyList<string> modifiers, bool front)
    {
        var arguments = Target(window, element, null, front);
        arguments["key"] = key;
        // Chords too since Cua 0.86, which has no `hotkey` any more.
        if (modifiers.Count > 0) arguments["modifiers"] = modifiers.ToList();
        return Hand("press_key", arguments, front);
    }

    /// <summary>A web page's dropdown, in front and in one call so that the window stays there:
    /// a real click on it (pixels of the last picture), the entry's name key by key, Return.
    /// Measured on a Mac: pressing it through Accessibility does not open it in a web view, and
    /// Chrome's menu takes no text typed as a whole, only keys one by one.</summary>
    public async Task<Outcome> ChooseInWeb(Window window, Point point, string value)
    {
        List<object> steps = [new { tool = "click", args = new { x = point.X, y = point.Y } }];
        steps.AddRange(Characters.Of(value.ToLower(CultureInfo.CurrentCulture)).Select(c => new { tool = "press_key", args = new { key = c == " " ? "space" : c } }));
        steps.Add(new { tool = "press_key", args = new { key = "return" } });
        var arguments = new Dictionary<string, object?> { ["pid"] = window.Pid, ["window_id"] = window.Id, ["delivery_mode"] = "foreground", ["delay_ms"] = 120, ["steps"] = steps };
        if (Session.Value is { } session) arguments["session"] = session;
        var result = await Call("run_steps", arguments, refusalsToo: true).ConfigureAwait(false);
        // Refused as a whole, before any step: Cua's usual answer says why.
        if (Part(result, "structuredContent") is not { } state || Items(state, "steps") is not { Count: > 0 } done) return OutcomeOf(result, front: true);
        var failed = Whole(state, "failed_step");
        // Not even the click went: nothing was sent. Why, the step says.
        if (failed == 0) return new Outcome(Effect.Refused, Why(Code(Json.Text(done[0], "message"))), IsFront: true);
        return new Outcome(failed is null ? Effect.Unverifiable : Effect.Partial, IsFront: true);
    }

    public Task<Outcome> Scroll(Window window, Token? element, Point? point, string direction, long amount, bool front)
    {
        var arguments = Target(window, element, point, front);
        arguments["direction"] = direction;
        arguments["amount"] = amount;
        return Hand("scroll", arguments, front);
    }

    public Task<Outcome> Drag(Window window, Point from, Point to, bool front)
    {
        var arguments = Target(window, null, null, front);
        arguments["from_x"] = from.X;
        arguments["from_y"] = from.Y;
        arguments["to_x"] = to.X;
        arguments["to_y"] = to.Y;
        return Hand("drag", arguments, front);
    }

    /// <summary>An item of the program's menu bar, by its path: ["File", "Save"].</summary>
    public Task<Outcome> Menu(Window window, IReadOnlyList<string> path, bool front)
    {
        var arguments = new Dictionary<string, object?> { ["pid"] = window.Pid, ["window_id"] = window.Id, ["path"] = path };
        if (front) arguments["delivery_mode"] = "foreground";
        return Hand("invoke_menu", arguments, front);
    }

    /// <summary>The window comes forward and stays so, until somora puts back what was in front.</summary>
    public Task<Outcome> ToFront(Window window) => Hand("bring_to_front", new() { ["pid"] = window.Pid, ["window_id"] = window.Id }, true);

    /// <summary>A program in front again, as it was before somora brought a window forward;
    /// with the window that was on top, when known.</summary>
    public async Task ToFront(int pid, long? window)
    {
        var arguments = new Dictionary<string, object?> { ["pid"] = pid };
        if (window is not null) arguments["window_id"] = window;
        await Call("bring_to_front", arguments, refusalsToo: true).ConfigureAwait(false);
    }

    /// <summary>A program, started or found running, in the background; with a file or address
    /// for it to open. Without a program, what opens that by itself.</summary>
    public async Task<Launched> Launch(string? app, ProgramKind kind, string? open, CancellationToken stopped = default)
    {
        var arguments = new Dictionary<string, object?>();
        if (app is not null)
        {
            arguments[kind switch { ProgramKind.Path => "path", ProgramKind.PackagedApp => "aumid", _ => "name" }] = app;
            // Beside a program Cua opens `urls` in what opens them by itself.
            if (open is not null) arguments["additional_arguments"] = new[] { open };
        }
        else if (open is not null) arguments["urls"] = new[] { open };
        var result = await Call("launch_app", arguments, stopped: stopped).ConfigureAwait(false);
        if (Part(result, "structuredContent") is not { } state || Whole(state, "pid") is not { } pid) throw new Failure(TextOf(result) ?? "Cua said nothing about the program.");
        var windows = (Items(state, "windows") ?? []).Select(w => WindowOf(w, (int)pid)).OfType<Window>().ToList();
        // `launch_state` on a Mac, `running` on Windows, as 0.79.3 says it.
        var isRunning = Part(state, "launch_state") is { } launch ? Truth(launch, "process_running") : Truth(state, "running");
        return new Launched((int)pid, windows, isRunning ?? false);
    }

    private static Dictionary<string, object?> Target(Window window, Token? element, Point? point, bool front)
    {
        var arguments = new Dictionary<string, object?> { ["pid"] = window.Pid };
        if (element is not null)
        {
            arguments["element_token"] = element.Text;
            // In front Cua needs the window; with an element it must be that one's.
            if (front) arguments["window_id"] = window.Id;
        }
        else
        {
            arguments["window_id"] = window.Id;
            if (point is { } at)
            {
                arguments["x"] = at.X;
                arguments["y"] = at.Y;
            }
        }
        if (front) arguments["delivery_mode"] = "foreground";
        return arguments;
    }

    /// <summary>Why nothing was sent, in somora's words; Cua's own code when there is none for it.</summary>
    public static string Why(string? code) => code switch
    {
        null or "" => "refused",
        "background_unavailable" or "background_occluded" or "select_menu_would_raise_window" or "popup_menu_would_raise_window" or "context_menu_would_raise_window" or "foreground_required" or "browser_field_needs_keystrokes" => "needs-front",
        "background_uipi_blocked" => OutOfReach,
        "user_busy" => "person-busy",
        // Cua 0.85 and later, for text with no element in a window without one field in focus.
        "target_focus_unconfirmed" or "unfocused_no_text_control" or "unfocused_multiple_text_controls" or "unfocused_chromium_host" => "no-focus",
        "menu_path_unavailable" or "menu_item_disabled" or "menu_path_ambiguous" => "no-menu-item",
        "invalid_element_token" or "stale_element_token" or "stale_revision" => "stale",
        "screen_locked" => "locked",
        "automation_consent_required" or "file_name_needs_rename" => "not-here",
        _ => code,
    };

    /// <summary>A hand and what became of it. A refusal is an outcome, not a failure: it says
    /// that nothing was sent.</summary>
    private async Task<Outcome> Hand(string tool, Dictionary<string, object?> arguments, bool front)
    {
        // Cua's pictures and snapshots belong to the session that read them.
        if (Session.Value is { } session) arguments["session"] = session;
        return OutcomeOf(await Call(tool, arguments, refusalsToo: true).ConfigureAwait(false), front);
    }

    /// <summary>Cua's answer to a hand in somora's terms. Anything it does not say clearly
    /// counts as sent, never as done or as nothing sent.</summary>
    public static Outcome OutcomeOf(JsonElement result, bool front)
    {
        var state = Part(result, "structuredContent");
        var delivery = state is { } s ? Part(s, "delivery") : null;
        var isFront = front || (delivery is { } d && Json.Text(d, "mode") == "foreground");
        var isError = Truth(result, "isError") ?? false;
        if (state is { } refused && Part(refused, "refusal") is { } refusal) return new Outcome(Effect.Refused, Why(Json.Text(refusal, "code")), IsFront: isFront);
        // On Windows some refusals are only a sentence, without anything beside it.
        if (isError && TextOf(result) is { } text)
        {
            if (text.StartsWith("UIPI:", StringComparison.Ordinal)) return new Outcome(Effect.Refused, OutOfReach, IsFront: isFront);
            if (text.StartsWith("foreground_unavailable:", StringComparison.Ordinal)) return new Outcome(Effect.Refused, "foreground_unavailable", IsFront: isFront);
        }
        var said = state is { } a ? Json.Text(a, "effect") : null;
        Effect? effect = said switch
        {
            "confirmed" => Effect.Confirmed,
            "partial" => Effect.Partial,
            "unverifiable" => Effect.Unverifiable,
            "suspected_noop" => Effect.SuspectedNoop,
            "refused" => Effect.Refused,
            // A dropdown without that entry, on Windows: nothing was changed.
            "none" when isError => Effect.Refused,
            _ => null,
        };
        // Beside `error`, and at the top: on Windows with an error, and for a refusal of
        // input in the background ("background_unavailable", "target_focus_unconfirmed").
        var code = state is { } c ? (Part(c, "error") is { } error ? Json.Text(error, "code") : null) ?? (isError || effect == Effect.Refused ? Json.Text(c, "code") : null) : null;
        if (code is not null || effect == Effect.Refused) code = Why(code);
        if (effect is not { } known) return new Outcome(Effect.Unverifiable, code, IsFront: isFront);
        var delivered = delivery is { } count ? Whole(count, "delivered_count") : null;
        // An error beside a confirmation is no confirmation.
        if (known == Effect.Confirmed && isError) return new Outcome(Effect.Unverifiable, code, delivered, IsFront: isFront);
        return new Outcome(known, code, delivered, state is { } t ? Json.Text(t, "committed") : null, isFront);
    }

    /// <summary>The code in front of Cua's reason, such as `screen_locked` in
    /// "screen_locked: window_id …".</summary>
    public static string? Code(string? degraded) => degraded?.Split(':', 2, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault()?.Trim(' ') is { Length: > 0 } code ? code : null;

    /// <summary>Shown text goes right after the element it belongs to, top to bottom; what
    /// belongs to nothing listed comes last.</summary>
    public static IReadOnlyList<Element> InOrder(IReadOnlyList<Element> elements, IReadOnlyList<Element> shown)
    {
        var byParent = shown.OrderBy(e => e.Top).ThenBy(e => e.Left).GroupBy(e => e.Parent ?? -1).ToDictionary(g => g.Key, g => g.ToList());
        var all = new List<Element>();
        foreach (var element in elements)
        {
            all.Add(element);
            if (byParent.Remove(element.Index, out var rows)) all.AddRange(rows);
        }
        foreach (var rows in byParent.Values) all.AddRange(rows);
        return all;
    }

    private static Element? ElementOf(JsonElement e, bool isShown)
    {
        if (Json.Text(e, "role") is not { } kind) return null;
        var index = Whole(e, "element_index");
        if (!isShown && index is null) return null;
        var isPassword = Truth(e, "is_password");
        var inWeb = Truth(e, "in_web_content") ?? false;
        var role = Role(kind, isPassword ?? false, takesText: (Items(e, "actions") ?? []).Any(a => a.ValueKind == JsonValueKind.String && a.GetString() == "set_value") && !inWeb);
        var label = new[] { "label", "title", "description" }.Select(n => Json.Text(e, n)).FirstOrDefault(t => !string.IsNullOrEmpty(t));
        var value = e.TryGetProperty("value", out var v) ? v.ValueKind switch
        {
            JsonValueKind.String => Json.Text(e, "value"),
            JsonValueKind.True => "1",
            JsonValueKind.False => "0",
            JsonValueKind.Number => v.TryGetInt64(out var whole) ? whole.ToString(CultureInfo.InvariantCulture) : v.GetDouble().ToString("R", CultureInfo.InvariantCulture),
            _ => null,
        } : null;
        // What a Mac has as the value, Windows says apart from it.
        if (role is "AXCheckBox" or "AXRadioButton" && Truth(e, "selected") is { } isOn) value = isOn ? "1" : "0";
        if (value == label || value?.Length == 0) value = null;
        var frame = Part(e, "frame");
        double Side(string name) => frame is { } f ? Number(f, name) ?? 0 : 0;
        return new Element
        {
            Index = index ?? -1, Role = role, Label = label is null ? null : Short(label), Value = value is null ? null : Short(value),
            IsEnabled = Truth(e, "enabled") ?? true, Depth = Whole(e, "depth") ?? 0, Parent = Whole(e, "parent_index"), IsShown = isShown,
            Top = Side("y"), Left = Side("x"), Width = Side("w"), Height = Side("h"),
            InWeb = inWeb, IsPassword = isPassword ?? role == "AXSecureTextField",
        };
    }

    /// <summary>Windows' kinds of elements (UI Automation) under the names a Mac has for them,
    /// which the rules here and the server's words go by. What has no counterpart keeps its
    /// own name behind `AX`, which the server takes off.</summary>
    public static string Role(string kind, bool isPassword = false, bool takesText = false) => kind switch
    {
        _ when kind.StartsWith("AX", StringComparison.Ordinal) => kind,
        "Edit" => isPassword ? "AXSecureTextField" : "AXTextField",
        // A page, or the text of an editor.
        "Document" => takesText ? "AXTextArea" : "AXWebArea",
        "Text" => "AXStaticText",
        "ComboBox" => "AXPopUpButton",
        "Spinner" => "AXIncrementor",
        "Hyperlink" => "AXLink",
        "Tab" => "AXTabGroup",
        "TabItem" => "AXTab",
        "ToolBar" => "AXToolbar",
        "ProgressBar" => "AXProgressIndicator",
        "Tree" => "AXOutline",
        "DataGrid" => "AXTable",
        "DataItem" => "AXRow",
        "Pane" or "Custom" => "AXGroup",
        "Separator" => "AXSplitter",
        _ => $"AX{kind}",
    };

    private static Rect RectOf(JsonElement b) => new(Number(b, "x") ?? 0, Number(b, "y") ?? 0, Number(b, "width") ?? 0, Number(b, "height") ?? 0);

    [GeneratedRegex(@"\s+")]
    internal static partial Regex Spaces { get; }

    /// <summary>Long labels cut short: a mail's whole text is not a label.</summary>
    private static string Short(string text)
    {
        var line = Spaces.Replace(text, " ");
        return Characters.Count(line) > 200 ? $"{Characters.First(line, 200)}…" : line;
    }

    private static JsonElement? Part(JsonElement body, string name) => body.ValueKind == JsonValueKind.Object && body.TryGetProperty(name, out var part) && part.ValueKind == JsonValueKind.Object ? part : null;
    private static List<JsonElement>? Items(JsonElement body, string name) => body.ValueKind == JsonValueKind.Object && body.TryGetProperty(name, out var list) && list.ValueKind == JsonValueKind.Array ? [.. list.EnumerateArray()] : null;
    private static bool? Truth(JsonElement body, string name) => body.ValueKind == JsonValueKind.Object && body.TryGetProperty(name, out var v) ? v.ValueKind switch { JsonValueKind.True => true, JsonValueKind.False => false, _ => null } : null;
    private static double? Number(JsonElement body, string name) => body.ValueKind == JsonValueKind.Object && body.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;
    private static long? Whole(JsonElement body, string name) => Number(body, name) is { } n ? (long)n : null;

    private static string? TextOf(JsonElement result) => (Items(result, "content") ?? []).Select(c => Json.Text(c, "text")).FirstOrDefault(t => !string.IsNullOrEmpty(t));

    // MARK: The child

    /// <summary>One run of Cua. Everything that comes back carries the run it belongs to: what
    /// a stopped run says late is dropped.</summary>
    private sealed class Child(int run, Process process)
    {
        public int Run { get; } = run;
        public Process Process { get; } = process;
        private volatile bool isRetired;
        public bool IsRetired => isRetired;
        public void Retire() => isRetired = true;
        public bool IsAlive => !Process.HasExited;
        /// <summary>Writes go to a thread of their own: a Cua that reads nothing must not hold
        /// up a stop.</summary>
        public System.Collections.Concurrent.BlockingCollection<Action> Writes { get; } = [];
    }

    /// <summary>One request on its way; a write that has not happened yet looks here first.</summary>
    private sealed class Waiting(int run)
    {
        public int Run { get; } = run;
        public TaskCompletionSource<JsonElement> Answer { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Flag Over { get; } = new();
        public CancellationTokenSource Limit { get; } = new();
    }

    /// <summary>Returns once every Cua that was ended has exited, at most after a second.</summary>
    public Task Gone() => actor.Run(async () =>
    {
        var clock = Stopwatch.StartNew();
        while (ending.Any(c => c.IsAlive) && clock.Elapsed < TimeSpan.FromSeconds(1)) await Task.Delay(20);
        ending.RemoveAll(c => !c.IsAlive);
    });

    /// <summary>Ends it. Asked to, or after a pause.</summary>
    public Task Stop() => actor.Do(StopNow);

    private void StopNow()
    {
        idle?.Cancel();
        idle = null;
        starting = null;
        foreach (var old in new[] { child, launching }.OfType<Child>()) Retire(old, "Cua was stopped.");
    }

    /// <summary>Fails what waits on this run and ends it: without its input Cua ends by itself,
    /// and what does not is ended a moment later.</summary>
    private void Retire(Child old, string why)
    {
        if (child == old) child = null;
        if (launching == old) launching = null;
        old.Retire();
        foreach (var id in waiting.Where(w => w.Value.Run == old.Run).Select(w => w.Key).ToList()) Settle(id, old.Run, new Failure(why));
        // Behind writes that are queued; they see the run is over and skip.
        if (!old.Writes.IsAddingCompleted)
        {
            old.Writes.Add(() => old.Process.StandardInput.Close());
            old.Writes.CompleteAdding();
        }
        ending.RemoveAll(c => !c.IsAlive || c == old);
        ending.Add(old);
        _ = Task.Run(async () =>
        {
            await Task.Delay(300).ConfigureAwait(false);
            // It ends in this very moment.
            try { if (old.IsAlive) old.Process.Kill(); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { }
        });
    }

    /// <param name="refusalsToo">An answer that is an error comes back as it is, for a hand to
    /// read what it says.</param>
    private async Task<JsonElement> Call(string tool, Dictionary<string, object?> arguments, bool refusalsToo = false, CancellationToken stopped = default) =>
        (await Called(tool, arguments, refusalsToo, stopped).ConfigureAwait(false)).Result;

    /// <summary>The answer, and the run of Cua that gave it.</summary>
    private Task<(JsonElement Result, int Run)> Called(string tool, Dictionary<string, object?> arguments, bool refusalsToo, CancellationToken stopped) => actor.Run(async () =>
    {
        stopped.ThrowIfCancellationRequested();
        if (Halt.Value?.IsSet == true) throw new Failure("Cua was stopped.");
        var child = await Ready();
        stopped.ThrowIfCancellationRequested();
        // Checked here, where a stop cannot come between it and the write.
        if (Halt.Value?.IsSet == true) throw new Failure("Cua was stopped.");
        var answer = await Send(child, "tools/call", new { name = tool, arguments }, stopped);
        if (Part(answer, "error") is { } error) throw new Failure(Json.Text(error, "message") ?? "Cua refused.");
        var result = Part(answer, "result") ?? throw new Failure("Cua answered something unreadable.");
        if (Truth(result, "isError") == true && !refusalsToo) throw new Failure(TextOf(result) ?? "Cua refused.");
        return (result, child.Run);
    });

    /// <summary>The running Cua, started first when there is none.</summary>
    private async Task<Child> Ready()
    {
        if (child is { IsRetired: false, IsAlive: true } now) return now;
        if (starting is { } under) return await under.Task;
        if (child is { } old) Retire(old, "Cua ended.");
        var run = ++runs;
        var start = actor.Queue(() => Launch(run));
        starting = (run, start);
        try { return await start; }
        finally { if (starting?.Run == run) starting = null; }
    }

    /// <summary>Started and greeted, or nothing: a Cua that does not answer the greeting is
    /// ended, not used.</summary>
    private async Task<Child> Launch(int run)
    {
        if (starting?.Run != run) throw new Failure("Cua was stopped.");
        var about = new ProcessStartInfo(program, ["mcp", "--direct", "--embedded", "--host-bundle-id", hostBundle])
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
        };
        // Nothing goes to Cua's makers, nothing looks for updates; none of the person's own
        // Cua settings apply.
        foreach (var name in about.Environment.Keys.Where(k => k.StartsWith("CUA_", StringComparison.OrdinalIgnoreCase)).ToList()) about.Environment.Remove(name);
        about.Environment["CUA_DRIVER_RS_TELEMETRY_ENABLED"] = "false";
        about.Environment["CUA_TELEMETRY_ENABLED"] = "false";
        about.Environment["CUA_DRIVER_RS_UPDATE_CHECK"] = "false";
        Process process;
        try { process = Process.Start(about) ?? throw new InvalidOperationException("nothing was started"); }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException or IOException) { throw new Failure($"Cua could not be started: {e.Message}"); }
        // What Cua says about itself can name windows; it goes nowhere.
        _ = Drop(process.StandardError.BaseStream);
        var made = new Child(run, process);
        launching = made;
        new Thread(() => Read(made)) { IsBackground = true, Name = "cua reads" }.Start();
        new Thread(() => Write(made)) { IsBackground = true, Name = "cua writes" }.Start();
        try
        {
            var version = typeof(CuaDriver).Assembly.GetName().Version?.ToString(3) ?? "?";
            var hello = await Send(made, "initialize", new { protocolVersion = "2025-06-18", capabilities = new { }, clientInfo = new { name = "somora", version } }, default);
            if (Part(hello, "result") is null) throw new Failure("Cua did not accept the greeting.");
            if (starting?.Run != run || launching != made) throw new Failure("Cua was stopped.");
        }
        catch
        {
            Retire(made, "Cua could not be started.");
            throw;
        }
        launching = null;
        child = made;
        Write(made, new { jsonrpc = "2.0", method = "notifications/initialized" }, null, null);
        KeepFor(made);
        return made;
    }

    private async Task<JsonElement> Send(Child to, string method, object parameters, CancellationToken stopped)
    {
        // Retired between being handed out and now.
        if (to.IsRetired || (to != child && to != launching)) throw new Failure("Cua was stopped.");
        if (waiting.Count >= MostWaiting) throw new Failure("Cua is not keeping up; try again shortly.");
        // Never used twice, across runs too.
        var id = ++next;
        var wait = new Waiting(to.Run);
        waiting[id] = wait;
        idle?.Cancel();
        _ = Expire(id, to, wait);
        // Not written yet: it never will be. Written: its answer is dropped.
        await using var cancelled = stopped.Register(() =>
        {
            wait.Over.Set();
            _ = actor.Do(() => Settle(id, to.Run, new OperationCanceledException(stopped)));
        });
        Write(to, new { jsonrpc = "2.0", id, method, @params = parameters }, wait, id);
        try { return await wait.Answer.Task; }
        finally { if (child == to) KeepFor(to); }
    }

    /// <summary>Cua answers one after the other: one that hangs holds up every other, so this
    /// run is over.</summary>
    private async Task Expire(long id, Child to, Waiting wait)
    {
        try { await Task.Delay(answerLimit, wait.Limit.Token); } catch (OperationCanceledException) { return; }
        if (waiting.GetValueOrDefault(id) == wait) Retire(to, "Cua did not answer in time.");
    }

    private void Write(Child to, object message, Waiting? wait, long? id)
    {
        var line = JsonSerializer.SerializeToUtf8Bytes(message, sent);
        if (to.Writes.IsAddingCompleted) return;
        to.Writes.Add(() =>
        {
            if (to.IsRetired || wait?.Over.IsSet == true) return;
            try
            {
                var input = to.Process.StandardInput.BaseStream;
                input.Write([.. line, (byte)'\n']);
                input.Flush();
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException)
            {
                if (id is { } number) _ = actor.Do(() => Settle(number, to.Run, new Failure("Cua has ended.")));
            }
        });
    }

    /// <summary>The names are Cua's, not ours to change.</summary>
    private static readonly JsonSerializerOptions sent = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    private static void Write(Child to)
    {
        foreach (var work in to.Writes.GetConsumingEnumerable())
        {
            // The last one closes the pipe, which may be broken.
            try { work(); } catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException) { }
        }
    }

    /// <summary>The one way a request ends: by its answer or a failed write, whichever is
    /// first, and only for its own run.</summary>
    private void Settle(long id, int run, object outcome)
    {
        if (!waiting.TryGetValue(id, out var wait) || wait.Run != run) return;
        waiting.Remove(id);
        wait.Over.Set();
        wait.Limit.Cancel();
        if (outcome is Exception problem) wait.Answer.TrySetException(problem);
        else wait.Answer.TrySetResult((JsonElement)outcome);
    }

    /// <summary>Ends this run once it has not been used for a while.</summary>
    private void KeepFor(Child now)
    {
        idle?.Cancel();
        var pause = idle = new CancellationTokenSource();
        _ = End();
        async Task End()
        {
            try { await Task.Delay(idleLimit, pause.Token); } catch (OperationCanceledException) { return; }
            if (child == now && waiting.Count == 0) StopNow();
        }
    }

    private static async Task Drop(Stream stream)
    {
        try { await stream.CopyToAsync(Stream.Null).ConfigureAwait(false); }
        catch (Exception e) when (e is IOException or ObjectDisposedException or OperationCanceledException) { }
    }

    /// <summary>One message a line; answers by their number.</summary>
    private void Read(Child from)
    {
        try
        {
            using var lines = new StreamReader(from.Process.StandardOutput.BaseStream, new UTF8Encoding(false));
            while (lines.ReadLine() is { } line)
            {
                JsonElement answer;
                try
                {
                    using var document = JsonDocument.Parse(line);
                    answer = document.RootElement.Clone();
                }
                catch (JsonException) { continue; }
                if (Whole(answer, "id") is { } id) _ = actor.Do(() => Settle(id, from.Run, answer));
            }
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException) { }
        from.Process.WaitForExit();
        var code = from.Process.ExitCode;
        _ = actor.Do(() => Retire(from, string.Create(CultureInfo.InvariantCulture, $"Cua ended (code {code}).")));
    }
}

/// <summary>Characters as a person counts them, which is how Swift counts a text.</summary>
internal static class Characters
{
    public static int Count(string text) => new StringInfo(text).LengthInTextElements;

    /// <summary>The first ones, or all of it.</summary>
    public static string First(string text, int count) => string.Concat(Of(text).Take(count));

    public static IEnumerable<string> Of(string text)
    {
        for (var parts = StringInfo.GetTextElementEnumerator(text); parts.MoveNext();) yield return parts.GetTextElement();
    }
}
