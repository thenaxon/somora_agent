import AppKit
import SwiftUI

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private let options = LaunchOptions(arguments: CommandLine.arguments)
    private let terminals = TerminalService()
    private let notifier = Notifier()
    private var menuBar: MenuBarItem?
    private var connectWindow: NSWindow?
    private var installWait: Task<(URL, String)?, Never>?
    private(set) var monitor: Monitor?
    private(set) var windows: WindowCoordinator?
    private(set) var device: Device?
    private let natives = NativeWindows()
    private let updates = Updates()
    private var noticed: [SessionRef: Task<Void, Never>] = [:]
    /// Clicked in a notice before a server was connected.
    private var wanted: Notifier.Target?
    #if DEBUG
    private var check: SelfCheck?
    #endif

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = MainMenu.make()
        updates.start()
        do { try terminals.start() } catch { log.error("terminals open in the web client: \(error.localizedDescription, privacy: .public)") }
        let menuBar = MenuBarItem(monitor: { [weak self] in self?.monitor }, device: { [weak self] in self?.device })
        menuBar.onAgent = { [weak self] agent in
            guard let self else { return }
            windows?.openChat(SessionRef(agent: agent, session: monitor?.activity.sessionToOpen(for: agent) ?? "main"))
        }
        menuBar.onSession = { [weak self] ref in self?.windows?.openChat(ref) }
        menuBar.onDesktop = { [weak self] in self?.showDesktop(nil) }
        menuBar.onConnect = { [weak self] in self?.connectToServer(nil) }
        menuBar.onDevice = { [weak self] in self?.useThisMac(nil) }
        menuBar.onActivity = { [weak self] in self?.showActivity(nil) }
        self.menuBar = menuBar
        notifier.onOpen = { [weak self] target in self?.open(target) }
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(didWake), name: NSWorkspace.didWakeNotification, object: nil)

        if let server = options.server {
            use(server: server, key: options.key)
        } else if let server = Preferences.server {
            use(server: server, key: KeyStore.key(for: server))
        } else {
            connectToServer(nil)
        }
        #if DEBUG
        if let name = options.device, let device {
            Task { do throws(Device.Refusal) { try await device.pair(name: name, allows: .filesAndCommands, description: "") } catch { log.error("not paired: \(error.text, privacy: .public)") } }
        }
        if let report = options.checkReport {
            check = SelfCheck(app: self, report: report)
            check?.start()
            return
        }
        #endif
        notifier.start()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { showDesktop(nil) }
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        windows?.save()
        device?.quit()
    }

    /// Told once for each server and version, not on every check.
    private var toldTooOld: String?

    static func tooOld(_ server: URL, have: String?, need: String) -> String {
        let host = server.host() ?? "your server"
        let running = have.map { "runs somora \($0)" } ?? "runs a somora too old to say its version"
        return "\(host) \(running). This app needs \(need) or newer. On the computer where your somora server runs, open a terminal and run: somora update. The server restarts, and the app connects again by itself. If someone else runs the server, ask them to update it."
    }

    private func tellTooOld(_ server: URL, have: String?, need: String) {
        let key = "\(server.absoluteString) \(have ?? "-") \(need)"
        guard toldTooOld != key else { return }
        toldTooOld = key
        let alert = NSAlert()
        alert.messageText = "Your somora server needs an update"
        alert.informativeText = Self.tooOld(server, have: have, need: need)
        alert.addButton(withTitle: "Copy Command")
        alert.addButton(withTitle: "Check Again")
        alert.addButton(withTitle: "Close")
        NSApp.activate()
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString("somora update", forType: .string)
        case .alertSecondButtonReturn:
            toldTooOld = nil
            monitor?.connect()
        default: break
        }
    }

    @objc private func didWake() {
        monitor?.connect()
        device?.wake()
    }

    // MARK: Server

    private func use(server: URL, key: String?) {
        monitor?.stop()
        device?.stop()
        natives.closeAll()
        windows?.closeAll()
        let windows = WindowCoordinator(server: server, remembers: options.checkReport == nil)
        let monitor = Monitor(client: ServerClient(url: server, key: key))
        self.windows = windows
        self.monitor = monitor
        let device = Device(client: monitor.client)
        self.device = device
        windows.client = device.pairing?.id
        device.onChange = { [weak self, weak windows, weak device] in
            self?.menuBar?.update()
            windows?.client = device?.pairing?.id
        }
        device.onStopped = { [weak self] in self?.useThisMac(nil) }
        notifier.server = server
        for task in noticed.values { task.cancel() }
        noticed = [:]
        windows.onRetry = { [weak monitor] in monitor?.connect() }
        windows.openTerminal = { [terminals, weak device] tmux, target in
            await terminals.open(TerminalAccess(server: server, key: key, tmux: tmux, target: target, isHere: target.map { device?.isHere($0, tmux: tmux) ?? false }))
        }
        monitor.onChange = { [weak self, weak monitor, weak windows] in
            self?.menuBar?.update()
            if case .offline(let problem) = monitor?.state { windows?.isOffline(problem) }
            if case .serverTooOld(let have, let need) = monitor?.state {
                windows?.isOffline(Self.tooOld(server, have: have, need: need))
                // Not inside the state change: the alert runs its own loop.
                DispatchQueue.main.async { self?.tellTooOld(server, have: have, need: need) }
            }
        }
        monitor.onSignedIn = { [weak windows] cookie in await windows?.signedIn(cookie) }
        monitor.onWrongKey = { [weak self] error in self?.showConnect(server: server, problem: error.localizedDescription) }
        monitor.onEvent = { [weak self] event in self?.handle(event) }
        monitor.onInboxNews = { [notifier] entry in notifier.inbox(entry) }
        windows.start()
        monitor.connect()
        device.start()
        menuBar?.update()
        if let target = wanted {
            wanted = nil
            open(target)
        }
    }

    @objc func connectToServer(_ sender: Any?) {
        Task {
            var server = monitor?.client.url
            if server == nil {
                // somora on this very Mac is the likely case to suggest.
                let local = URL(string: "http://127.0.0.1:\(ServerAddress.defaultPort)")!
                let probe = try? await URLSession.shared.data(from: local.appending(path: "auth/status"))
                if (probe?.1 as? HTTPURLResponse)?.statusCode == 200 { server = local }
            }
            showConnect(server: server, problem: nil)
        }
    }

    private func showConnect(server: URL?, problem: String?) {
        connectWindow?.close()
        let signIn: (URL, String) async -> String? = { [weak self] server, key in
            do {
                _ = try await ServerClient(url: server, key: key).signIn()
                try KeyStore.set(key.isEmpty ? nil : key, for: server)
            } catch { return error.localizedDescription }
            Preferences.server = server
            self?.connectWindow?.close()
            self?.use(server: server, key: key.isEmpty ? nil : key)
            return nil
        }
        let view = ConnectView(address: server?.absoluteString ?? "", problem: problem, connect: signIn) { [weak self] in
            guard await InstallHere.start() else { return nil }
            // Ends when the window closes.
            let waiting = Task { await InstallHere.waitForServer() }
            self?.installWait = waiting
            guard let (server, key) = await waiting.value else { return nil }
            return await signIn(server, key)
        }
        let content = NSHostingController(rootView: view)
        let window = NSWindow(contentViewController: content)
        window.styleMask = [.titled, .closable]
        window.title = "somora"
        window.isReleasedWhenClosed = false
        window.setContentSize(content.view.fittingSize)
        window.center()
        // Closed: no more waiting for an installer.
        NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.installWait?.cancel() }
        }
        connectWindow = window
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    // MARK: This Mac

    @objc func useThisMac(_ sender: Any?) {
        guard let device else { return connectToServer(sender) }
        natives.show("This Mac", DeviceView(device: device))
    }

    @objc func checkForUpdates(_ sender: Any?) { updates.check() }

    @objc func toggleAutomaticUpdates(_ sender: Any?) { updates.automatic.toggle() }

    private func showAutomatic(_ item: NSMenuItem) -> Bool {
        item.state = updates.automatic ? .on : .off
        return updates.running
    }

    @objc func showActivity(_ sender: Any?) {
        if let device { natives.show("Agent Activity on This Mac", resizable: true, ActivityView(device: device)) }
    }

    // MARK: Notices

    private func open(_ target: Notifier.Target) {
        guard let windows else {
            wanted = target
            return
        }
        switch target {
        case .chat(let ref): windows.openChat(ref)
        case .card(let project, let id): windows.openCard(project: project, id: id)
        case .link(let url): NSWorkspace.shared.open(url)
        case .desktop: windows.showDesktop()
        }
    }

    private func handle(_ event: ActivityEvent) {
        switch event {
        case .turn(let ref, _): announceReply(ref)
        case .seen(let ref, _):
            noticed.removeValue(forKey: ref)?.cancel()
            notifier.clearReply(ref)
        case .questionOpen(let ref, _, let text):
            Task {
                if await windows?.isInFront(ref) != true { notifier.question(ref, text: text) }
            }
        case .questionClosed(let ref, _): notifier.clearQuestion(ref)
        default: break
        }
    }

    /// A moment later: the reply is stored by then, and several events of
    /// one turn become one notice.
    private func announceReply(_ ref: SessionRef) {
        noticed[ref]?.cancel()
        noticed[ref] = Task {
            try? await Task.sleep(for: .seconds(1.2))
            guard !Task.isCancelled, let monitor, let windows else { return }
            if await windows.isInFront(ref) {
                try? await monitor.client.markSeen(ref)
                return
            }
            // The question has a notice of its own.
            guard !monitor.activity.asking.contains(ref), monitor.activity.marks[ref]?.isUnread == true else { return }
            guard let events = try? await monitor.client.history(ref, limit: 200), let text = ReplyNotice.text(in: events) else { return }
            // Read, or followed by a newer reply, while the text was fetched.
            guard !Task.isCancelled, monitor.activity.marks[ref]?.isUnread == true else { return }
            noticed[ref] = nil
            notifier.reply(ref, text: text)
        }
    }

    // MARK: Menu

    @objc func showDesktop(_ sender: Any?) {
        if let windows { windows.showDesktop() } else { connectToServer(sender) }
    }

    @objc func newSession(_ sender: Any?) {
        guard let monitor, let windows else { return }
        let front = windows.frontAgent
        guard let wanted = NewSession.ask(agents: monitor.agents, preselected: front) else { return }
        Task {
            do {
                let id = try await monitor.client.createSession(agent: wanted.agent, name: wanted.name)
                let ref = SessionRef(agent: wanted.agent, session: id)
                // Beside a chat in its own window, the new one gets one too.
                if front != nil { windows.openChatInOwnWindow(ref) } else { windows.openChat(ref) }
            } catch {
                let alert = NSAlert()
                alert.messageText = "The session was not created."
                alert.informativeText = error.localizedDescription
                alert.runModal()
            }
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(newSession(_:)): monitor?.agents.isEmpty == false
        case #selector(useThisMac(_:)), #selector(showActivity(_:)): device != nil
        case #selector(checkForUpdates(_:)): updates.canCheck
        case #selector(toggleAutomaticUpdates(_:)): showAutomatic(item)
        default: true
        }
    }
}
