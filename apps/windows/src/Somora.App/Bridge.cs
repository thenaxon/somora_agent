namespace Somora.App;

/// <summary>The script that runs before each page (web/src/lib/mac-app.ts in somora has
/// the other side).</summary>
internal static class Bridge
{
    /// <summary>The page is written for WebKit, so it finds WebKit's way to send a
    /// message here. No features yet: windows come in phase 3, terminals in phase 4.
    /// The answer is always false, "it did not happen", and the page then does it
    /// itself. A real answer needs a way back from the app, which comes with them.
    /// WebView2 also runs this in frames, where the page's app has no business.</summary>
    public const string Script = """
        (() => {
          if (window !== window.top) return;
          window.somoraMac = Object.freeze({ features: Object.freeze([]) });
          const app = window.chrome.webview;
          const postMessage = async (message) => { app.postMessage(message); return false; };
          window.webkit = Object.freeze({ messageHandlers: Object.freeze({ somora: Object.freeze({ postMessage }) }) });
        })();
        """;
}
