import Foundation

/// The script that runs before each page (web/src/lib/mac-app.ts in
/// somora has the other side).
enum Bridge {
    /// `sharing`: the display settings to hand over, for pages that do not
    /// share a store. Each page then reports what it stores, and the app
    /// passes it on, as a browser does between tabs.
    /// `draft`: what was typed in the window this one takes over from.
    /// `client`: this Mac's pairing, sent along with what is written here.
    static func script(sharing settings: [String: String]?, draft: String?, client: String?) -> String {
        let packed = draft.flatMap { try? JSONSerialization.data(withJSONObject: $0, options: .fragmentsAllowed) }.map { String(decoding: $0, as: UTF8.self) } ?? "undefined"
        let features = "window.somoraMac = Object.freeze({ features: Object.freeze(['windows', 'terminal', 'terminal-target', 'panels']), draft: \(packed) }); window.somoraMacClient = \(client.map { "'\($0)'" } ?? "undefined");"
        guard let settings, let data = try? JSONSerialization.data(withJSONObject: settings) else { return features }
        return features + """
        (() => {
          const set = Storage.prototype.setItem, remove = Storage.prototype.removeItem;
          const shared = (key) => key === 'somora-chat-zoom' || key.startsWith('somora.');
          const report = (message) => window.webkit.messageHandlers.somora.postMessage(message).catch(() => {});
          for (const [key, value] of Object.entries(\(String(decoding: data, as: UTF8.self)))) set.call(localStorage, key, value);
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
        """
    }
}
