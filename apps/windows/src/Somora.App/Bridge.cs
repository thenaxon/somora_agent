using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Somora.Core;

namespace Somora.App;

/// <summary>What is typed in a window but not sent.</summary>
/// <param name="Draft">As the page packed it.</param>
/// <param name="IsUploading">A file is still on its way to the server.</param>
/// <param name="Blocked">Why a desktop window cannot go back now, in the page's words.</param>
internal readonly record struct TypedDraft(string? Draft, bool IsUploading, string? Blocked = null);

/// <summary>The scripts for the pages (web/src/lib/mac-app.ts in somora has the other
/// side). Everything put into one is JSON that also escapes what is special in scripts.</summary>
internal static partial class Bridge
{
    /// <summary>Runs before each page. The page is written for WebKit, so it finds
    /// WebKit's way to send a message here; WebView2 has no replies, so messages are
    /// numbered and the app answers with the number. WebView2 also runs this in frames,
    /// where the page's app has no business.</summary>
    /// <param name="sharing">The display settings to hand over, for pages that do not
    /// share a store. Each page then reports what it stores, and the app passes it on,
    /// as a browser does between tabs.</param>
    /// <param name="draft">What was typed in the window this one takes over from.</param>
    /// <param name="client">This PC's pairing on the server.</param>
    public static string Script(IReadOnlyDictionary<string, string>? sharing, string? draft, string? client = null) => $$"""
        (() => {
          if (window !== window.top) return;
          window.somoraMac = Object.freeze({ features: Object.freeze(['windows', 'terminal', 'terminal-target', 'panels']), draft: {{(draft is null ? "undefined" : JsonSerializer.Serialize(draft))}} });
          {{Client(client)}};
          const app = window.chrome.webview;
          const waiting = new Map();
          let last = 0;
          app.addEventListener('message', (event) => {
            const done = waiting.get(event.data?.id);
            waiting.delete(event.data?.id);
            done?.(event.data.done === true);
          });
          const postMessage = (message) => new Promise((done) => {
            const id = ++last;
            waiting.set(id, done);
            app.postMessage({ id, message });
          });
          window.webkit = Object.freeze({ messageHandlers: Object.freeze({ somora: Object.freeze({ postMessage }) }) });
          let shown = '';
          const look = () => {
            const color = [document.body, document.documentElement].map((e) => e ? getComputedStyle(e).backgroundColor : '').find((c) => c.startsWith('rgb(')) ?? '';
            if (color && color !== shown) app.postMessage({ look: shown = color });
          };
          const watch = () => {
            look();
            const changes = new MutationObserver(look);
            for (const element of [document.documentElement, document.body, document.head]) if (element) changes.observe(element, { attributes: true, childList: element === document.head });
          };
          if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch); else watch();
          window.addEventListener('load', look);
        })();
        """ + (sharing is null ? "" : $$"""

        (() => {
          if (window !== window.top) return;
          const set = Storage.prototype.setItem, remove = Storage.prototype.removeItem;
          const shared = (key) => key === 'somora-chat-zoom' || key.startsWith('somora.');
          const report = (message) => window.webkit.messageHandlers.somora.postMessage(message).catch(() => {});
          for (const [key, value] of Object.entries({{JsonSerializer.Serialize(sharing)}})) set.call(localStorage, key, value);
          Storage.prototype.setItem = function (key, value) {
            const before = this.getItem(key);
            set.call(this, key, value);
            if (this === localStorage && shared(String(key)) && before !== String(value)) report({ type: 'preference', key: String(key), value: String(value) });
          };
          Storage.prototype.removeItem = function (key) {
            remove.call(this, key);
            if (this === localStorage && shared(String(key))) report({ type: 'preference', key: String(key) });
          };
          window.addEventListener('somora:mac-preference', (event) => {
            const { key, value } = event.detail;
            const oldValue = localStorage.getItem(key);
            if (value === null) remove.call(localStorage, key); else set.call(localStorage, key, value);
            window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: value, storageArea: localStorage, url: location.href }));
          });
        })();
        """);

    /// <summary>Tells the page something (<see cref="PageEvent"/>).</summary>
    public static string Event(string json) => $"window.dispatchEvent(new CustomEvent('somora:mac', {{ detail: {json} }}))";

    /// <summary>Another window stored a display setting, or removed it (null).</summary>
    public static string Preference(string key, string? value) =>
        $"window.dispatchEvent(new CustomEvent('somora:mac-preference', {{ detail: {{ key: {JsonSerializer.Serialize(key)}, value: {JsonSerializer.Serialize(value)} }} }}))";

    /// <summary>Tells the page which machine on the server this PC is; null: none.</summary>
    public static string Client(string? id) => $"window.somoraMacClient = {(id is null ? "undefined" : JsonSerializer.Serialize(id))}";

    public const string AskForDraft = "window.somoraMacDraft?.() ?? null";

    /// <param name="json">What the script gave.</param>
    public static TypedDraft ReadDraft(string? json)
    {
        try
        {
            using var answer = JsonDocument.Parse(json ?? "null");
            var body = answer.RootElement;
            if (body.ValueKind != JsonValueKind.Object) return default;
            var blocked = Json.Text(body, "blocked") is { Length: > 0 } why ? why[..Math.Min(why.Length, 300)] : null;
            return new(Json.Text(body, "draft"), body.TryGetProperty("uploading", out var uploading) && uploading.ValueKind == JsonValueKind.True, blocked);
        }
        catch (JsonException) { return default; }
    }

    /// <summary>The session of this agent in front on the desktop, in a list. The desktop
    /// stores its open windows as it goes. Only the chat in front on it counts: one behind
    /// another window is not seen, and marking it read lost a reply (2026-12-21).</summary>
    public static string AskForFront(string agent) =>
        "(() => { const l = JSON.parse(localStorage.getItem('somora-web-layout') || '{}'); const w = (l.windows ?? []).find((w) => w.id === l.focusedId); "
        + $"return w && w.kind === 'chat' && !w.minimized && w.agentName === {JsonSerializer.Serialize(agent)} ? [w.sessionId ?? 'main'] : []; }})()";

    public static bool IsFront(string? json, string session)
    {
        try { return JsonSerializer.Deserialize<string[]>(json ?? "null")?.Any(s => s is not null && Session.IsSame(s, session)) == true; }
        catch (JsonException) { return false; }
    }

    // What a page sends

    /// <summary>A message and the number to answer it with.</summary>
    public static (int Id, PageMessage? Message)? ReadMessage(JsonElement body) =>
        body.ValueKind == JsonValueKind.Object && body.TryGetProperty("id", out var id) && id.ValueKind == JsonValueKind.Number && id.TryGetInt32(out var number) && body.TryGetProperty("message", out var message)
            ? (number, PageMessage.Parse(message))
            : null;

    public static string Answer(int id, bool done) => $"{{\"id\":{id.ToString(CultureInfo.InvariantCulture)},\"done\":{(done ? "true" : "false")}}}";

    [GeneratedRegex(@"\Argb\((\d{1,3}), ?(\d{1,3}), ?(\d{1,3})\)\z")]
    private static partial Regex Rgb { get; }

    /// <summary>The colour behind the page, for the title bar.</summary>
    public static (byte R, byte G, byte B)? ReadLook(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object || Json.Text(body, "look") is not { } text || Rgb.Match(text) is not { Success: true } m) return null;
        return byte.TryParse(m.Groups[1].ValueSpan, out var r) && byte.TryParse(m.Groups[2].ValueSpan, out var g) && byte.TryParse(m.Groups[3].ValueSpan, out var b) ? (r, g, b) : null;
    }

    public static bool IsLight((byte R, byte G, byte B) color) => (0.299 * color.R + 0.587 * color.G + 0.114 * color.B) / 255 > 0.5;
}

/// <summary>What the app tells the desktop page, as JSON (MacEvent in
/// web/src/lib/mac-app.ts).</summary>
internal static class PageEvent
{
    public static string Windows(IEnumerable<SingleView.Chat> chats, IEnumerable<SingleView.Panel>? panels = null) =>
        JsonSerializer.Serialize(new { type = "windows", chats = chats.Select(c => new { agent = c.Agent, session = c.Session }), panels = (panels ?? []).Select(p => p.Name) });

    /// <summary>A desktop window back from a window of its own, with what it showed.</summary>
    public static string OpenPanel(string panel, string? draft)
    {
        var fields = new Dictionary<string, string> { ["type"] = "openPanel", ["panel"] = panel };
        if (draft is not null) fields["draft"] = draft;
        return JsonSerializer.Serialize(fields);
    }

    public static string OpenChat(SessionRef about, string? draft)
    {
        var fields = new Dictionary<string, string> { ["type"] = "openChat", ["agent"] = about.Agent, ["session"] = about.Session };
        if (draft is not null) fields["draft"] = draft;
        return JsonSerializer.Serialize(fields);
    }

    public static string OpenCard(string project, string id) => JsonSerializer.Serialize(new { type = "openCard", project, id });
    public static string OpenBrowser(string id, string title) => JsonSerializer.Serialize(new { type = "openBrowser", id, title });
}
