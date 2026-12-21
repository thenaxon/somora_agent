#if DEBUG
import AppKit
import WebKit

/// Plays through the real app on a test server whose agents answer with
/// "Echo: <text>": `--self-check <report>`. Writes one line per check and
/// quits. Not for a server anyone works with: it sends messages.
final class SelfCheck {
    private unowned let app: AppDelegate
    private let report: String
    private var lines: [String] = []

    init(app: AppDelegate, report: String) {
        self.app = app
        self.report = report
    }

    func start() {
        Task {
            await run()
            let failed = lines.count { $0.hasPrefix("FAIL") }
            lines.append("\(lines.count - failed) ok, \(failed) failed")
            try? (lines.joined(separator: "\n") + "\n").write(toFile: report, atomically: true, encoding: .utf8)
            NSApp.terminate(nil)
        }
    }

    private func check(_ name: String, _ ok: Bool, _ detail: String = "") { lines.append(ok ? "ok   \(name)" : "FAIL \(name) \(detail)") }

    private func until(_ seconds: Double = 15, _ condition: () async -> Bool) async -> Bool {
        let end = Date.now.addingTimeInterval(seconds)
        while Date.now < end {
            if await condition() { return true }
            try? await Task.sleep(for: .milliseconds(150))
        }
        return false
    }

    private func js(_ window: WebWindow?, _ script: String, _ arguments: [String: Any] = [:]) async -> Any? {
        guard let window else { return nil }
        return try? await window.webView.callAsyncJavaScript(script, arguments: arguments, in: nil, contentWorld: .page)
    }
    private func holds(_ window: WebWindow?, _ expression: String) async -> Bool { await js(window, "return !!(\(expression))") as? Bool == true }

    private func pageFollows(_ window: WebWindow?) async -> Bool {
        guard let window, let mac = window.window else { return false }
        for size in [NSSize(width: 900, height: 600), NSSize(width: 1200, height: 750)] {
            mac.setContentSize(size)
            guard await until(3, { await holds(window, "innerWidth === \(Int(size.width))") }) else { return false }
        }
        return true
    }

    private func clickTile(_ name: String) async {
        _ = await js(app.windows?.desktop, "[...document.querySelectorAll('.desktop-area *')].find((e) => !e.children.length && e.textContent.trim() === name).click()", ["name": name])
    }

    private func send(_ window: WebWindow, agent: String, session: String, _ text: String) async {
        _ = await js(window, "await fetch('/chat/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent, session, text }) })", ["agent": agent, "session": session, "text": text])
    }

    private func run() async {
        guard let windows = app.windows, let monitor = app.monitor else { return check("a server is given", false) }
        check("connected", await until { monitor.state == .online }, "\(monitor.state)")
        check("desktop loads signed in", await until { await holds(windows.desktop, "document.querySelector('.desktop-area')") })
        check("agents known to the app", await until { monitor.agents.count >= 2 })

        // A chat from the desktop into its own window.
        _ = await until { await holds(windows.desktop, "[...document.querySelectorAll('.desktop-area *')].some((e) => !e.children.length && e.textContent.trim() === 'ada')") }
        await clickTile("ada")
        check("chat opens on the desktop", await until { await holds(windows.desktop, "document.querySelector('[data-testid=\"window-detach\"]')") })
        let type = "const t = document.querySelector('.chat-input textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, text); t.dispatchEvent(new Event('input', { bubbles: true }))"
        _ = await js(windows.desktop, type, ["text": "half a thought"])
        _ = await js(windows.desktop, "document.querySelector('[data-testid=\"window-detach\"]').click()")
        check("detach opens a Mac window", await until { windows.others.count == 1 })
        check("what was typed comes along", await until { await holds(windows.others.first, "document.querySelector('.chat-input textarea')?.value === 'half a thought'") })
        check("and closes it on the desktop", await until { await holds(windows.desktop, "!document.querySelector('.window .chat-header')") })
        await clickTile("ada")
        check("click on the agent opens no second one", await until(3) { NSApp.orderedWindows.first { $0.isVisible && $0.title.contains("ada") || $0.title == "somora" } === windows.others.first?.window } && windows.others.count == 1)

        // Three at once, each with an answer of its own.
        let name = "check\(Int(Date.now.timeIntervalSince1970) % 100_000)"
        let made = try? await monitor.client.createSession(agent: "ada", name: name)
        check("session made", made != nil)
        windows.openChatInOwnWindow(SessionRef(agent: "bob", session: "main"))
        windows.openChatInOwnWindow(SessionRef(agent: "ada", session: made ?? name))
        windows.openChatInOwnWindow(SessionRef(agent: "ada", session: name))
        check("three windows, a session under two names is one", windows.others.count == 3, "\(windows.others.count)")
        for window in windows.others {
            guard case .chat(let agent, let session) = window.view else { continue }
            _ = await until { await holds(window, "document.querySelector('.chat-header') && document.querySelector('.chat-input textarea')") }
            let text = "hello \(agent) \(Session.name(session)) \(name)"
            await send(window, agent: agent, session: session, text)
            let answered = await until { await js(window, "return document.body.textContent.includes(text)", ["text": "Echo: \(text)"]) as? Bool == true }
            check("answer in the window of \(agent) \(Session.name(session) == name ? "(new session)" : session)", answered)
        }
        check("titles", Set(windows.others.compactMap { $0.window?.title }) == ["ada · main", "bob · main", "ada · \(name)"], "\(windows.others.compactMap { $0.window?.title })")

        // Every page knows this Mac's pairing, also after a reload.
        let knows = { (id: String?) in
            for window in windows.others + [windows.desktop].compactMap({ $0 }) where await !self.holds(window, id.map { "window.somoraMacClient === '\($0)'" } ?? "window.somoraMacClient === undefined") { return false }
            return true
        }
        let before = windows.client
        windows.client = "c_check"
        check("pages know the pairing", await until(5) { await knows("c_check") })
        windows.others.last?.webView.reload()
        _ = await until(3) { await holds(windows.others.last, "document.readyState !== 'complete'") }
        check("also after a reload", await until { if await holds(windows.others.last, "document.querySelector('.chat-header')") { await knows("c_check") } else { false } })
        windows.client = nil
        check("and when it is gone", await until(5) { await knows(nil) })
        windows.client = before

        // The look is shared.
        let sees = { (theme: String) in
            for window in windows.others where await !self.holds(window, "document.documentElement.dataset.theme === '\(theme)'") { return false }
            return true
        }
        for theme in ["light", "dark"] {
            _ = await js(windows.desktop, "localStorage.setItem('somora.web.theme', theme)", ["theme": theme])
            check("\(theme) reaches every window", await until(5) { await sees(theme) })
            let look: NSAppearance.Name = theme == "light" ? .aqua : .darkAqua
            check("and its title bar", await until(3) { windows.others.allSatisfy { $0.window?.appearance?.name == look } })
        }

        // The page follows its window, also after something was shown in
        // full screen: WebKit takes the page out of the window for that.
        check("the page follows the window", await pageFollows(windows.desktop))
        _ = await js(windows.desktop, "await document.documentElement.requestFullscreen()")
        check("full screen", await until(8) { windows.desktop?.webView.fullscreenState == .inFullscreen })
        _ = await js(windows.desktop, "await document.exitFullscreen()")
        check("and back", await until(8) { windows.desktop?.webView.fullscreenState == .notInFullscreen })
        check("the page follows the window after full screen", await pageFollows(windows.desktop))
        windows.desktop?.window?.toggleFullScreen(nil)
        check("the whole window in full screen", await until(8) { windows.desktop?.window?.styleMask.contains(.fullScreen) == true })
        try? await Task.sleep(for: .seconds(2))
        windows.desktop?.window?.toggleFullScreen(nil)
        check("and back again", await until(8) { windows.desktop?.window?.styleMask.contains(.fullScreen) == false })
        try? await Task.sleep(for: .seconds(2))
        check("the page follows the window after that too", await pageFollows(windows.desktop))

        // Session switch to one that is open elsewhere.
        if let bob = windows.others.first(where: { $0.window?.title.hasPrefix("bob") == true }) {
            let refused = await js(bob, "return await window.webkit.messageHandlers.somora.postMessage({ type: 'sessionChanged', agent: 'ada', session: 'main' })") as? Bool
            check("a chat open elsewhere is not shown twice", refused == false)
            let unknown = await js(bob, "return await window.webkit.messageHandlers.somora.postMessage({ type: 'run', command: 'ls' })") as? Bool
            check("an unknown message is refused", unknown == false)
            let foreign = await js(bob, "const f = document.createElement('iframe'); f.srcdoc = '<p>x'; document.body.append(f); await new Promise((r) => { f.onload = r }); const h = f.contentWindow.webkit?.messageHandlers?.somora; return h ? await h.postMessage({ type: 'openChat', agent: 'ada', session: 'main' }) : false") as? Bool
            check("a frame inside a page is refused", foreign == false)
        }

        // Back to the desktop.
        windows.others.first { $0.window?.title == "ada · main" }?.backToDesktop(nil)
        check("back to the desktop", await until { await holds(windows.desktop, "document.querySelector('.window .chat-header')") } && windows.others.count == 2)
        check("with what was typed", await until { await holds(windows.desktop, "document.querySelector('.window .chat-input textarea')?.value === 'half a thought'") })

        // Notices need the state behind them.
        let quiet = SessionRef(agent: "ada", session: made ?? name)
        check("app sees unread marks", monitor.activity.marks[quiet]?.unreadAt != nil)
        let history = try? await monitor.client.history(quiet, limit: 200)
        check("reply text for a notice", history.flatMap(ReplyNotice.text)?.hasPrefix("Echo: hello ada") == true)

        // The desktop window can be closed and opened again.
        windows.desktop?.close()
        check("desktop closed", windows.desktop == nil)
        windows.openChat(SessionRef(agent: "ada", session: "main"))
        check("a chat brings the desktop back", await until { await holds(windows.desktop, "document.querySelector('.window .chat-header')") })
    }
}
#endif
