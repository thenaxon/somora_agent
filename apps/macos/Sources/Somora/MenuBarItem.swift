import AppKit

/// The symbol in the menu bar: is the server there, who is working, who
/// has something unread, and which agent is at work on this Mac.
final class MenuBarItem: NSObject, NSMenuDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let monitor: () -> Monitor?
    private let device: () -> Device?
    var onSession: (SessionRef) -> Void = { _ in }
    var onDesktop: () -> Void = {}
    var onConnect: () -> Void = {}
    var onRemoveHere: () -> Void = {}
    var onDevice: () -> Void = {}
    var onActivity: () -> Void = {}

    private let icon: NSImage? = {
        let image = NSImage(named: "MenuBarIcon") ?? NSImage(systemSymbolName: "bubble.left", accessibilityDescription: nil)
        image?.isTemplate = true
        image?.size = NSSize(width: 18, height: 18)
        return image
    }()

    private static let screenIcon: NSImage? = {
        let image = NSImage(systemSymbolName: "cursorarrow.motionlines", accessibilityDescription: "An agent uses the screen")
        image?.isTemplate = true
        return image
    }()

    init(monitor: @escaping () -> Monitor?, device: @escaping () -> Device?) {
        self.monitor = monitor
        self.device = device
        super.init()
        item.button?.image = icon
        item.button?.imagePosition = .imageLeading
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.delegate = self
        item.menu = menu
        update()
    }

    func update() {
        let monitor = monitor()
        let online = monitor?.state == .online
        // Agents, as the dots on the desktop: not every old session.
        let waiting = monitor.map { Set($0.activity.unread.union($0.activity.asking).map(\.agent)).count } ?? 0
        item.button?.appearsDisabled = !online
        let here = atWorkHere
        // An agent using the screen has a sign of its own: it may move things the person sees.
        let screen = device()?.controlling
        item.button?.image = screen == nil ? icon : Self.screenIcon
        item.button?.title = (here.isEmpty ? "" : " \(here.joined(separator: ", "))") + (online && waiting > 0 ? " \(waiting)" : "")
        // The number counts agents with something unread or a question;
        // say so where the pointer finds it (2026-12-21 report).
        item.button?.toolTip = online && waiting > 0 ? "\(waiting) \(waiting == 1 ? "agent has" : "agents have") something unread or a question" : nil
        item.button?.setAccessibilityLabel((online ? "somora, \(waiting) agents with something unread or a question" : "somora, not connected") + (here.isEmpty ? "" : ", \(here.joined(separator: " and ")) at work on this Mac") + (screen.map { ", \($0) uses the screen; Control-Option-Command-Period stops it" } ?? ""))
    }

    /// The agents doing something on this Mac right now.
    private var atWorkHere: [String] {
        (device()?.deeds ?? []).reduce(into: []) { if !$0.contains($1.agent) { $0.append($1.agent) } }
    }

    /// Built when it opens, so it is always current.
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let monitor = monitor()
        let host = monitor?.client.url.host() ?? "somora"
        let status = switch monitor?.state {
        case nil: "Not set up"
        case .connecting: "Connecting to \(host)…"
        case .online: "Connected to \(host)"
        case .offline: "\(host) does not answer"
        case .serverTooOld(let have, let need): "\(host) needs an update (has \(have ?? "an old somora"), needs \(need))"
        }
        menu.addItem(withTitle: status, action: nil, keyEquivalent: "").isEnabled = false
        if let monitor, monitor.state == .online, !monitor.agents.isEmpty {
            menu.addItem(.separator())
            let waiting = Set(monitor.activity.unread.union(monitor.activity.asking).map(\.agent)).count
            if waiting > 0 {
                menu.addItem(withTitle: "\(waiting) with something unread or a question", action: nil, keyEquivalent: "").isEnabled = false
            }
            for agent in monitor.agents {
                // Every state, not the first: working hid unread before.
                let states = monitor.activity.states(of: agent.name)
                let entry = NSMenuItem(title: [agent.icon, agent.name].compactMap(\.self).joined(separator: " "), action: nil, keyEquivalent: "")
                if !states.isEmpty { entry.badge = NSMenuItemBadge(string: states.joined(separator: " · ")) }
                entry.submenu = sessions(of: agent.name, monitor)
                menu.addItem(entry)
            }
        }
        if let device = device() {
            menu.addItem(.separator())
            if let pairing = device.pairing {
                let state = pairing.isPaused ? "paused" : device.status == .connected ? AgentLevel(pairing).title.lowercased() : "not connected"
                menu.addItem(withTitle: "This Mac for agents: \(state)", action: nil, keyEquivalent: "").isEnabled = false
                if let agent = device.controlling {
                    menu.addItem(withTitle: "\(agent) uses the screen  (⌃⌥⌘. stops it)", action: nil, keyEquivalent: "").isEnabled = false
                }
                for deed in device.deeds.suffix(5) {
                    let entry = menu.addItem(withTitle: "\(deed.agent): \(deed.kind.replacing("-", with: " ")) \(deed.command.prefix(60))", action: nil, keyEquivalent: "")
                    entry.isEnabled = false
                    entry.indentationLevel = 1
                }
                add(to: menu, pairing.isPaused ? "Allow Agent Access Again" : "Pause Agent Access", #selector(togglePause))
                add(to: menu, "This Mac…", #selector(showDevice))
            } else {
                add(to: menu, "Use This Mac with Agents…", #selector(showDevice))
            }
            add(to: menu, "Activity…", #selector(showActivity))
        }
        menu.addItem(.separator())
        add(to: menu, "Open at Login", #selector(toggleLogin))
        menu.items.last?.state = OpenAtLogin.isOn ? .on : .off
        add(to: menu, "Show Desktop", #selector(showDesktop))
        add(to: menu, "Connect to Server…", #selector(connect))
        // Only where somora is set up on this Mac.
        if InstallHere.isInstalled { add(to: menu, "Remove somora from this Mac…", #selector(removeHere)) }
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit somora", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
    }

    /// An agent's submenu: open what needs the person (as a click on the
    /// agent did before), then its recent sessions as on the desktop tile.
    private func sessions(of agent: String, _ monitor: Monitor) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let target = monitor.activity.sessionToOpen(for: agent)
        let recent = monitor.recent[agent] ?? []
        let targetTitle = target == "main" ? "main" : recent.first { $0.id == target }?.title ?? target
        // The session named here, not one worked out again at the click:
        // a reply arriving while the menu is open must not change it.
        let open = NSMenuItem(title: "Open \(targetTitle)", action: #selector(openSession(_:)), keyEquivalent: "")
        open.target = self
        open.representedObject = SessionRef(agent: agent, session: target)
        menu.addItem(open)
        if target != "main" {
            let main = NSMenuItem(title: "Open main", action: #selector(openSession(_:)), keyEquivalent: "")
            main.target = self
            main.representedObject = SessionRef(agent: agent, session: "main")
            menu.addItem(main)
        }
        let others = recent.filter { $0.id != target }
        if !others.isEmpty {
            menu.addItem(.separator())
            menu.addItem(withTitle: "Recent sessions", action: nil, keyEquivalent: "").isEnabled = false
            for session in others {
                let entry = NSMenuItem(title: session.title, action: #selector(openSession(_:)), keyEquivalent: "")
                let states = monitor.activity.states(of: agent, session: session.id)
                if !states.isEmpty { entry.badge = NSMenuItemBadge(string: states.joined(separator: " · ")) }
                entry.target = self
                entry.representedObject = SessionRef(agent: agent, session: session.id)
                menu.addItem(entry)
            }
        }
        return menu
    }

    private func add(to menu: NSMenu, _ title: String, _ action: Selector) { menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self }

    @objc private func openSession(_ sender: NSMenuItem) { (sender.representedObject as? SessionRef).map(onSession) }
    @objc private func showDesktop() { onDesktop() }
    @objc private func connect() { onConnect() }
    @objc private func removeHere() { onRemoveHere() }
    @objc private func showDevice() { onDevice() }
    @objc private func showActivity() { onActivity() }
    @objc private func toggleLogin() { OpenAtLogin.toggle() }
    @objc private func togglePause() {
        guard let device = device(), let pairing = device.pairing else { return }
        device.set(isPaused: !pairing.isPaused)
        guard !pairing.isPaused else { return }
        // Pausing does not reach what runs in the background: show it.
        Task {
            await device.lookForLeft()
            if !device.left.isEmpty { onDevice() }
        }
    }
}
