import AppKit
import WebKit

/// Owns the windows: the desktop, and the chats and files in windows of
/// their own. A chat is open once, here or on the desktop.
final class WindowCoordinator: WebWindowOwner {
    let server: URL
    /// Opens a terminal. False: the page should show one itself.
    var openTerminal: (_ tmux: String?, _ target: String?) async -> Bool = { _, _ in false }
    var onRetry: () -> Void = {}

    private(set) var desktop: WebWindow?
    private(set) var others: [WebWindow] = []
    private var cookie: HTTPCookie?
    private var isSignedIn = false
    private var problem: String?
    private var desktopListens = false
    private var waiting: [[String: Any]] = []
    private let remembers: Bool
    private var saving: Task<Void, Never>?

    /// `remembers`: bring back the windows of last time, and keep the list.
    init(server: URL, remembers: Bool) {
        self.server = server
        self.remembers = remembers
    }

    /// This Mac's pairing with the server.
    var client: String? { didSet { for window in all { window.client = client } } }

    private var all: [WebWindow] { (desktop.map { [$0] } ?? []) + others }

    // MARK: Open and close

    func start() {
        showDesktop()
        guard remembers else { return }
        for saved in Preferences.windows(on: server) {
            let window = open(.single(saved.view), title: Self.title(of: saved.view), size: NSSize(width: 520, height: 640))
            window.keepsOnTop = saved.keepOnTop
            let frame = NSRectFromString(saved.frame)
            // A screen may be gone since then.
            if NSScreen.screens.contains(where: { $0.visibleFrame.intersects(frame.insetBy(dx: 40, dy: 40)) }) { window.window?.setFrame(frame, display: false) }
        }
        desktop?.window?.makeKeyAndOrderFront(nil)
    }

    static func title(of view: SingleView) -> String {
        switch view {
        case .chat(let agent, let session): "\(agent) · \(Session.name(session))"
        case .file(let path): (path as NSString).lastPathComponent
        case .panel(let name): name.prefix(1).uppercased() + name.dropFirst()
        }
    }

    func showDesktop() {
        if desktop == nil {
            desktopListens = false
            let size = NSScreen.main.map { NSSize(width: min(1440, $0.visibleFrame.width * 0.85), height: min(900, $0.visibleFrame.height * 0.85)) } ?? NSSize(width: 1280, height: 820)
            let window = WebWindow(.desktop, server: server, title: "somora", size: size, owner: self)
            desktop = window
            prepare(window)
        }
        bringForward(desktop)
    }

    private func bringForward(_ window: WebWindow?) {
        NSApp.activate()
        if window?.window?.isMiniaturized == true { window?.window?.deminiaturize(nil) }
        window?.showWindow(nil)
        window?.window?.makeKeyAndOrderFront(nil)
    }

    @discardableResult
    private func open(_ content: WebWindow.Content, title: String, size: NSSize, draft: String? = nil) -> WebWindow {
        let window = WebWindow(content, server: server, title: title, size: size, owner: self)
        window.draft = draft
        if let front = NSApp.keyWindow ?? others.last?.window, let own = window.window {
            own.setFrameTopLeftPoint(NSPoint(x: front.frame.minX + 40, y: front.frame.maxY - 40))
            own.setFrame(own.constrainFrameRect(own.frame, to: front.screen), display: false)
        }
        others.append(window)
        prepare(window)
        window.showWindow(nil)
        changed()
        return window
    }

    private func prepare(_ window: WebWindow) {
        window.client = client
        if isSignedIn {
            Task { await window.load(cookie: cookie) }
        } else if let problem {
            window.showOffline(problem)
        }
    }

    private func find(_ view: SingleView) -> WebWindow? { others.first { $0.view?.isSame(as: view) == true } }

    /// Shows a chat where it is open, else on the desktop.
    func openChat(_ ref: SessionRef, draft: String? = nil) {
        if let window = find(.chat(agent: ref.agent, session: ref.session)) {
            bringForward(window)
        } else {
            var event = ["type": "openChat", "agent": ref.agent, "session": ref.session]
            event["draft"] = draft
            tellDesktop(event)
        }
    }

    func openChatInOwnWindow(_ ref: SessionRef) {
        let view = SingleView.chat(agent: ref.agent, session: ref.session)
        bringForward(find(view) ?? open(.single(view), title: Self.title(of: view), size: NSSize(width: 520, height: 640)))
    }

    func openCard(project: String, id: String) { tellDesktop(["type": "openCard", "project": project, "id": id]) }

    func closeAll() {
        // The list of open windows stays as it is.
        saving?.cancel()
        isClosing = true
        for window in all { window.close() }
    }
    private var isClosing = false

    // MARK: Connection

    func signedIn(_ cookie: HTTPCookie?) async {
        self.cookie = cookie
        isSignedIn = true
        problem = nil
        for window in all where !window.isLoaded { await window.load(cookie: cookie) }
    }

    /// The server does not answer. Pages that were loaded stay: they
    /// connect again by themselves.
    func isOffline(_ problem: String) {
        self.problem = problem
        for window in all where !window.isLoaded { window.showOffline(problem) }
    }

    // MARK: The page shown in front

    /// Whether the person is looking at this chat.
    func isInFront(_ ref: SessionRef) async -> Bool {
        guard NSApp.isActive, let key = NSApp.keyWindow, let window = all.first(where: { $0.window === key }) else { return false }
        return await window.shows(ref)
    }

    /// The agent of the chat in front, if one has a window of its own.
    var frontAgent: String? {
        if case .chat(let agent, _) = others.first(where: { $0.window === NSApp.keyWindow })?.view { agent } else { nil }
    }

    // MARK: The desktop page

    private func tellDesktop(_ event: [String: Any]) {
        showDesktop()
        if desktopListens { desktop?.tell(event) } else { waiting.append(event) }
    }

    private func tellDesktopWindows() {
        guard desktopListens else { return }
        let chats: [[String: Any]] = others.compactMap {
            if case .chat(let agent, let session) = $0.view { ["agent": agent, "session": session] } else { nil }
        }
        let panels: [String] = others.compactMap {
            if case .panel(let name) = $0.view { name } else { nil }
        }
        desktop?.tell(["type": "windows", "chats": chats, "panels": panels])
    }

    // MARK: WebWindowOwner

    func webWindow(_ window: WebWindow, asks message: PageMessage) async -> Bool {
        switch message {
        case .desktopReady:
            guard window === desktop else { return false }
            desktopListens = true
            tellDesktopWindows()
            waiting.forEach(window.tell)
            waiting = []
            return true

        case .openWindow(let view, let title, let width, let height, let draft):
            if let open = find(view) {
                bringForward(open)
            } else {
                let size = NSSize(width: min(max(width ?? 520, 360), 2400), height: min(max(height ?? 640, 280), 1600))
                bringForward(open(.single(view), title: title, size: size, draft: draft))
            }
            return true

        case .openChat(let agent, let session):
            openChat(SessionRef(agent: agent, session: session))
            return true

        case .sessionChanged(let agent, let session):
            let view = SingleView.chat(agent: agent, session: session)
            if let open = find(view), open !== window {
                bringForward(open)
                return false
            }
            window.moved(to: view)
            return true

        case .openBrowser(let id, let title):
            tellDesktop(["type": "openBrowser", "id": id, "title": title])
            return true

        case .openTerminal(let tmux, let target):
            return await openTerminal(tmux, target)

        case .preference(let key, let value):
            Preferences.display[key] = value
            for other in all where other !== window { other.apply(preference: key, value: value) }
            return true
        }
    }

    func webWindow(_ window: WebWindow, opens url: URL) {
        if let view = SingleView(url: url), url.path().hasPrefix("/web") {
            bringForward(find(view) ?? open(.single(view), title: Self.title(of: view), size: NSSize(width: 760, height: 760)))
        } else {
            bringForward(open(.page(url), title: url.lastPathComponent, size: NSSize(width: 900, height: 700)))
        }
    }

    func webWindowRetries(_ window: WebWindow) {
        if window === desktop { desktopListens = false }
        if isSignedIn, problem == nil {
            Task { await window.load(cookie: cookie) }
        } else {
            onRetry()
        }
    }

    func webWindowGoesBack(_ window: WebWindow) {
        if case .panel(let name) = window.view {
            // What it shows (selection, filters) goes along, as a chat's draft does.
            Task {
                let shown = await window.typedDraft()
                if let blocked = shown.blocked { return await window.tellPerson(blocked) }
                var event: [String: Any] = ["type": "openPanel", "panel": name]
                if let state = shown.draft { event["draft"] = state }
                window.close()
                tellDesktop(event)
            }
            return
        }
        guard case .chat(let agent, let session) = window.view else { return }
        Task {
            let typed = await window.typedDraft()
            if typed.uploading { return await window.tellPerson("A file is still being uploaded. Try again when it is done.") }
            window.close()
            openChat(SessionRef(agent: agent, session: session), draft: typed.draft)
        }
    }

    func webWindowClosed(_ window: WebWindow) {
        if window === desktop {
            desktop = nil
            desktopListens = false
        } else {
            others.removeAll { $0 === window }
        }
        changed()
    }

    func webWindowChanged(_ window: WebWindow) { changed() }

    private func changed() {
        guard !isClosing else { return }
        tellDesktopWindows()
        guard remembers else { return }
        saving?.cancel()
        saving = Task {
            try? await Task.sleep(for: .milliseconds(300))
            if !Task.isCancelled { save() }
        }
    }

    /// Writes the list of open windows now.
    func save() {
        guard remembers, !isClosing else { return }
        let open = others.compactMap { window -> SavedWindow? in
            guard let view = window.view, let frame = window.window?.frame else { return nil }
            return SavedWindow(view: view, frame: NSStringFromRect(frame), keepOnTop: window.keepsOnTop)
        }
        Preferences.setWindows(open, on: server)
    }
}
