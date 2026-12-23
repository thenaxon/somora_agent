import AppKit
import ApplicationServices
import CoreGraphics
import CryptoKit
import Darwin

/// A window, as agents see it. The other side is `ScreenWindow` in
/// `src/machines/client.ts`.
nonisolated struct ScreenWindow: Encodable, Equatable, Sendable {
    var id: Int
    var app: String
    var title: String
    var front: Bool?
    var onScreen: Bool
}

nonisolated struct ScreenElement: Encodable, Equatable, Sendable {
    var i: Int
    var role: String
    var label: String?
    var value: String?
    /// Only when false.
    var enabled: Bool?
    var depth: Int?
    /// Only when true: text that is only shown.
    var shown: Bool?
}

nonisolated struct ScreenLook: Encodable, Sendable {
    struct Window: Encodable, Sendable {
        var id: Int
        var app: String
        var title: String
    }
    struct Picture: Encodable, Equatable, Sendable {
        var width: Int
        var height: Int
        var mime = "image/jpeg"
    }
    var window: Window
    /// Counts the looks of one session; an element's address is `<look>.<i>`.
    var look: Int
    var elements: [ScreenElement]
    var total: Int
    /// More elements than are listed.
    var truncated: Bool
    /// Why the app's description of the window is incomplete, when it is.
    var incomplete: String?
    var picture: Picture?
    var noPicture: String?
}

/// Who works on the screen: one agent's session, in one of its turns.
nonisolated struct ScreenWho: Equatable, Sendable {
    var agent: String
    var session: String
    /// The turn the server says runs in that session now; nil for a look.
    var turn: String?
    /// One session's looks and addresses are its own.
    var key: String { "\(agent)\n\(session)" }
}

/// One hand on a window, as an agent asked for it.
nonisolated struct ScreenAct: Equatable, Sendable {
    /// click, double_click, right_click, type, set, select, press, scroll, drag, menu
    var verb: String
    var window: Int
    /// An element of a look: "7.12".
    var element: String?
    /// A point in the picture of the newest look.
    var x: Double?
    var y: Double?
    /// Where a drag ends: an element, or a point.
    var to: String?
    var toX: Double?
    var toY: Double?
    var text: String?
    var value: String?
    /// "return", "cmd+s".
    var keys: String?
    var direction: String?
    var amount: Int?
    var menu: [String]?
    var front = false
    var picture = false
    var maxEdge = 0
}

/// What became of a hand. The other side is `ScreenActed` in
/// `src/machines/client.ts`.
nonisolated struct ScreenActed: Encodable, Equatable, Sendable {
    /// done: the app shows it. sent: on its way, not known to have
    /// arrived. refused: nothing was sent.
    var outcome: String
    /// Why it was refused or cut short.
    var why: String?
    /// For text: how many characters arrived, of how many.
    var arrived: Int?
    var of: Int?
    var front: Bool
    var app: String
    /// The look taken after it; its elements carry its number.
    var look: Int?
    /// What is new or different since the look it was planned from.
    var changed: [ScreenElement]?
    /// How many elements of that look are gone.
    var removed: Int?
    /// The window is gone.
    var closed: Bool?
    /// Windows of the same program that came up.
    var opened: [ScreenWindow]?
    /// What a dropdown shows afterwards.
    var shows: String?
    /// Typed text the field has not taken as its value yet.
    var unfinished: Bool?
    /// set: the element does not show the value afterwards; `shows`
    /// says what it shows.
    var notShown: Bool?
    /// A hand in the background after which the program had the keyboard
    /// focus: "back" when the person's window got it back, "kept" when
    /// that failed.
    var tookFocus: String?
    var picture: ScreenLook.Picture?
    var incomplete: String?
}

/// A program somora opened, and its windows.
nonisolated struct ScreenOpened: Encodable, Equatable, Sendable {
    var outcome: String
    var app: String
    var windows: [ScreenWindow]
    /// As for a hand: the program took the keyboard focus; "back" or "kept".
    var tookFocus: String? = nil
}

/// The windows here, for agents. Stands between the line and Cua so
/// that the host can be tested without a screen.
nonisolated protocol ScreenAccess: Sendable {
    func windows(app: String?) async throws -> [ScreenWindow]
    /// `who` tells one agent's session from another's.
    func look(_ window: Int, find: String?, picture: Bool, maxEdge: Int, who: String) async throws -> (ScreenLook, Data?)
    /// A program, a file or a web address, opened in the background.
    func open(app: String?, file: String?, url: String?, who: ScreenWho) async throws -> ScreenOpened
    /// One hand, with what the window shows afterwards.
    func act(_ act: ScreenAct, who: ScreenWho) async throws -> (ScreenActed, Data?)
    /// That session gives up the screen; with a turn, only if that turn has it.
    /// True when this turn had the screen and let go of it.
    func release(who: ScreenWho, ended: Bool) async -> Bool
    /// Access was paused or narrowed: Cua ends.
    func stop() async
    /// The line is gone: nobody uses the screen through it any more.
    func endControl() async
}

/// The program in front and its window on top, where keys go.
nonisolated struct PersonFocus: Equatable, Sendable {
    var pid: Int32
    var window: Int?
}

/// The person at this Mac, as far as somora may know: since when no key,
/// button or movement came from them, and what is in front. Made to be
/// replaced in tests.
nonisolated struct PersonInput: Sendable {
    /// Seconds since the last key, button, wheel or movement.
    var idle: @Sendable () -> Double
    /// The program in front.
    var front: @Sendable () -> Int32?
    /// The window on top at a point of the screen.
    var topWindow: @Sendable (Double, Double) -> Int?
    /// Lets go of buttons and modifier keys a stopped hand may have left down.
    var letGo: @Sendable () -> Void
    /// The program in front and its window on top. Without it, only the
    /// program.
    var focus: (@Sendable () -> PersonFocus?)? = nil
    /// Seconds since the last click of a button.
    var clicked: @Sendable () -> Double = { .infinity }
    /// What macOS has given the app, and whether the screen is locked.
    var rights: @Sendable () -> ScreenRights = { .now }
    var isLocked: @Sendable () -> Bool = { PersonInput.screenIsLocked }

    static var screenIsLocked: Bool {
        (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool ?? false
    }
    /// How long to wait between two looks at whether the person stopped,
    /// and how long at most.
    var tick: Duration = .milliseconds(250)
    var patience: Duration = .seconds(30)

    func focusNow() -> PersonFocus? { focus?() ?? front().map { PersonFocus(pid: $0, window: nil) } }

    static let system = PersonInput(
        idle: {
            let kinds: [CGEventType] = [.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .scrollWheel]
            // The hardware's count: what Cua sends to a program in the
            // background is not in it.
            return kinds.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? .infinity
        },
        front: { NSWorkspace.shared.frontmostApplication?.processIdentifier },
        topWindow: { x, y in
            let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
            let point = CGPoint(x: x, y: y)
            // Front to back: whatever can be seen there, panels, menus and
            // the menu bar included; not the screen saver's level and above.
            for window in list {
                let layer = window[kCGWindowLayer as String] as? Int ?? 0
                guard layer >= 0, layer < 1000, (window[kCGWindowAlpha as String] as? Double ?? 1) > 0 else { continue }
                guard let bounds = window[kCGWindowBounds as String], let rect = CGRect(dictionaryRepresentation: bounds as! CFDictionary), rect.contains(point) else { continue }
                // The Dock's one window lies over the whole screen, see-through
                // (measured): only its bar is on top. Not known where: on top.
                if let pid = window[kCGWindowOwnerPID as String] as? pid_t, NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.dock" {
                    guard let bar = dockBar(pid), !bar.contains(point) else { return window[kCGWindowNumber as String] as? Int }
                    continue
                }
                return window[kCGWindowNumber as String] as? Int
            }
            return nil
        },
        letGo: {
            let source = CGEventSource(stateID: .hidSystemState)
            let at = CGEvent(source: nil)?.location ?? .zero
            for (button, up) in [(CGMouseButton.left, CGEventType.leftMouseUp), (.right, .rightMouseUp), (.center, .otherMouseUp)] where CGEventSource.buttonState(.hidSystemState, button: button) {
                CGEvent(mouseEventSource: source, mouseType: up, mouseCursorPosition: at, mouseButton: button)?.post(tap: .cghidEventTap)
            }
            let flags = CGEventSource.flagsState(.hidSystemState)
            let keys: [(CGEventFlags, CGKeyCode)] = [(.maskCommand, 0x37), (.maskShift, 0x38), (.maskAlternate, 0x3A), (.maskControl, 0x3B), (.maskSecondaryFn, 0x3F)]
            for (flag, code) in keys where flags.contains(flag) {
                let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
                event?.flags = []
                event?.post(tap: .cghidEventTap)
            }
        },
        focus: {
            guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return nil }
            // The window with the focus, as Accessibility says: not the one on
            // top, which may be a popup (Chrome's address suggestions are a
            // window of their own above it, measured 2026-12-21).
            return PersonFocus(pid: pid, window: focusedWindow(pid))
        },
        clicked: {
            let kinds: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
            return kinds.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? .infinity
        })
}

/// The window number of a program's focused window. nil when that is
/// not known.
nonisolated private func focusedWindow(_ pid: pid_t) -> Int? {
    var window: CFTypeRef?
    guard AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute as CFString, &window) == .success,
          let window, CFGetTypeID(window) == AXUIElementGetTypeID() else { return nil }
    let element = window as! AXUIElement
    // The number, where macOS gives it.
    if let number = windowNumber(element) { return Int(number) }
    // Else by its place and size among the program's windows.
    var position: CFTypeRef?, size: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size) == .success,
          let position, let size, CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero, extent = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
    let frame = CGRect(origin: origin, size: extent)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let alike = list.filter {
        guard ($0[kCGWindowOwnerPID as String] as? pid_t) == pid, let bounds = $0[kCGWindowBounds as String], let rect = CGRect(dictionaryRepresentation: bounds as! CFDictionary) else { return false }
        return rect == frame
    }
    return alike.count == 1 ? alike[0][kCGWindowNumber as String] as? Int : nil
}

/// `_AXUIElementGetWindow`: not in the headers, used by every tool that
/// maps Accessibility windows to window numbers (Cua among them).
nonisolated private func windowNumber(_ element: AXUIElement) -> CGWindowID? {
    typealias Get = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { return nil }
    var number: CGWindowID = 0
    return unsafeBitCast(symbol, to: Get.self)(element, &number) == .success && number != 0 ? number : nil
}

/// Where the Dock's bar is, in screen points (top left): the frames of
/// its lists, as Accessibility gives them. nil when that is not known.
nonisolated private func dockBar(_ pid: pid_t) -> [CGRect]? {
    let app = AXUIElementCreateApplication(pid)
    var children: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXChildrenAttribute as CFString, &children) == .success, let all = children as? [AXUIElement] else { return nil }
    var bars: [CGRect] = []
    for child in all {
        var role: CFTypeRef?, position: CFTypeRef?, size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(child, kAXRoleAttribute as CFString, &role) == .success, role as? String == kAXListRole as String,
              AXUIElementCopyAttributeValue(child, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(child, kAXSizeAttribute as CFString, &size) == .success,
              let position, let size, CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { continue }
        var origin = CGPoint.zero, extent = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { continue }
        bars.append(CGRect(origin: origin, size: extent))
    }
    return bars.isEmpty ? nil : bars
}

nonisolated private extension Array where Element == CGRect {
    func contains(_ point: CGPoint) -> Bool { contains { $0.contains(point) } }
}

/// What macOS has given the app for the screen.
nonisolated struct ScreenRights: Equatable, Sendable {
    var accessibility: Bool
    var screenRecording: Bool

    static var now: ScreenRights { ScreenRights(accessibility: AXIsProcessTrusted(), screenRecording: CGPreflightScreenCaptureAccess()) }

    /// macOS asks the person, once for each; after that only System
    /// Settings changes it.
    static func ask() {
        if !AXIsProcessTrusted() { _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary) }
        if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    }

    /// The page of System Settings for one of them.
    static func settings(_ part: String) -> URL { URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_\(part)")! }
    static let accessibilitySettings = settings("Accessibility")
    static let screenRecordingSettings = settings("ScreenCapture")
}

/// Full Disk Access. Optional: without it macOS asks once for each
/// protected place (Desktop, Documents, Downloads, other volumes) when an
/// agent's command first goes there, and keeps some (Mail, Safari's data)
/// closed without asking. An app cannot ask for it; only System Settings
/// gives it, and there is no call that tells — reading a file that only
/// Full Disk Access opens is the test.
nonisolated enum FileRights {
    static var fullDiskAccess: Bool {
        let probe = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Application Support/com.apple.TCC/TCC.db").path
        let fd = open(probe, O_RDONLY)
        guard fd >= 0 else { return false }
        close(fd)
        return true
    }

    static let settings = ScreenRights.settings("AllFiles")
}

/// A look, kept for the hands that follow it.
nonisolated struct ScreenSeen {
    var look: Int
    var window: CuaDriver.Window
    var cua: CuaDriver.Look
    /// `hands` when it was taken.
    var after: Int
    /// Taken by somora after a hand planned from this look: the agent's
    /// addresses in that one still count, for what is still there.
    var follows: Int?
    /// Only elements with this text were asked for.
    var find: String?
}

nonisolated struct ScreenControl {
    var who: ScreenWho
    var last: ContinuousClock.Instant
}

/// The rules: what agents never see, when nothing is done, how looks
/// are counted. Cua does the seeing; one for the whole app.
actor DeviceScreen: ScreenAccess {
    /// Programs that ask the person for a right, a password, Touch ID or a
    /// decision: bundle id and program name, either one counts. Cua's own
    /// list (0.79.3), and the login window.
    static let askingPrograms: [(bundle: String, name: String)] = [
        ("com.apple.UserNotificationCenter", "UserNotificationCenter"),
        ("com.apple.SecurityAgent", "SecurityAgent"),
        ("com.apple.accessibility.universalAccessAuthWarn", "universalAccessAuthWarn"),
        ("com.apple.LocalAuthentication.UIAgent", "coreautha"),
        ("com.apple.coreservices.uiagent", "CoreServicesUIAgent"),
        ("com.apple.CoreLocationAgent", "CoreLocationAgent"),
    ]
    static let loginWindow = (bundle: "com.apple.loginwindow", name: "loginwindow")

    /// Most elements in one look, shown text included.
    static let mostElements = 250

    let cua: CuaDriver
    let person: PersonInput
    var looks: [String: Int] = [:]
    /// What macOS had given at the last request; Cua starts again when it changes.
    private var lastRights: ScreenRights?
    /// Counts stops: a look begun before one does not go on after it.
    var stops = 0

    /// The looks a session may still use, by number, and the newest one
    /// of each window.
    var seen: [String: [Int: ScreenSeen]] = [:]
    var newest: [String: [Int: Int]] = [:]
    /// Counts hands, and the last one of each session: a look is old
    /// once another session has used the screen after it.
    var hands = 0
    var lastHand: [String: Int] = [:]
    /// Who uses the screen now. Others still look; they do not act.
    var control: ScreenControl?
    var controlEnds: Task<Void, Never>?
    /// A hand at a time; the next waits until the last has really ended.
    var handBusy = false
    var handWaiting: [CheckedContinuation<Void, Never>] = []
    /// Told who uses the screen, nil when nobody does.
    var onControl: @Sendable (String?) -> Void = { _ in }
    /// Set by a stop; a new one after it.
    var halted = Flag()
    /// Looks of a window under way, and windows a hand points into now.
    var lookingAt: [Int: Int] = [:]
    var pointsIn: Set<Int> = []
    /// Turns that let go: a hand of theirs still on its way takes nothing.
    var endedTurns: [String] = []



    // Of the hands (DeviceHands.swift).
    static let settable: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField", "AXComboBox", "AXSlider", "AXIncrementor"]
    static let piece = 100
    static let changedShown = 40
    static let quietFor = 3.0

    /// Control ends this long after the last hand.
    static let controlLimit: Duration = .seconds(300)

    init(cua: CuaDriver, person: PersonInput = .system) {
        self.cua = cua
        self.person = person
    }

    func watch(_ onControl: @escaping @Sendable (String?) -> Void) { self.onControl = onControl }

    func windows(app: String?) async throws -> [ScreenWindow] {
        let all = try await visible()
        let wanted = all.filter { window in app.map { name in name.isEmpty || window.app.localizedCaseInsensitiveContains(name) } ?? true }
        let front = all.filter(\.isOnScreen).compactMap(\.order).max()
        return wanted.map { ScreenWindow(id: $0.id, app: $0.app, title: $0.title, front: $0.isOnScreen && front != nil && $0.order == front ? true : nil, onScreen: $0.isOnScreen) }
    }

    func look(_ id: Int, find: String?, picture: Bool, maxEdge: Int, who: String) async throws -> (ScreenLook, Data?) {
        let stops = try await check()
        let all = try await step(stops) { try await cua.windows() }
        guard let window = all.first(where: { $0.id == id }) else { throw DeviceFailure("no-window", "Window w\(id) is closed.") }
        if Self.isHidden(window) { throw DeviceFailure("protected") }
        try await validate(stops)
        // Not while a hand points into this window: its picture is the one Cua reads the points in.
        while pointsIn.contains(id) {
            try await Task.sleep(for: .milliseconds(20))
            try await validate(stops)
        }
        // Hands after this moment may not be in what it sees.
        let handsThen = hands
        lookingAt[id, default: 0] += 1
        defer { lookingAt[id, default: 1] -= 1 }
        let seen = try await step(stops) { try await cua.look(window, find: find, picture: picture, maxEdge: maxEdge, session: Self.session(who)) }
        if CuaDriver.code(seen.degraded) == "screen_locked" { throw DeviceFailure("locked") }
        try await validate(stops)
        var noPicture: String?
        if picture, seen.picture == nil {
            let why = seen.pictureError ?? CuaDriver.code(seen.degraded)
            if why == "px_window_not_found" || why == "px_capture_unavailable" {
                // Gone, or macOS asking the person right now, perhaps because
                // of this very look: then there is no picture until it is
                // answered. A list that cannot be had changes nothing.
                var now = all
                do { now = try await step(stops) { try await cua.windows() } } catch let failure as DeviceFailure where failure.code == "failed" {}
                if why == "px_window_not_found", !now.contains(where: { $0.id == id }) { throw DeviceFailure("no-window", "Window w\(id) is closed.") }
                if why == "px_capture_unavailable", now.contains(where: { $0.isOnScreen && Self.isAsking($0) }) { throw DeviceFailure("macos-asks") }
            }
            noPicture = "macOS gave none\(why.map { " (\($0))" } ?? "")."
        }
        // Nothing leaves after a lock, a lost right or a stop meanwhile.
        try await validate(stops)
        let count = keep(seen, of: window, for: who, find: find, after: handsThen)
        let elements = Self.listed(seen.elements)
        let incomplete = Self.incomplete(seen)
        let look = ScreenLook(
            window: .init(id: window.id, app: window.app, title: seen.title), look: count,
            elements: Array(elements.prefix(Self.mostElements)),
            total: elements.count,
            truncated: elements.count > Self.mostElements || (seen.isTruncated && incomplete == nil),
            incomplete: incomplete,
            picture: seen.picture == nil ? nil : .init(width: seen.width, height: seen.height),
            noPicture: noPicture)
        return (look, seen.picture)
    }

    /// Access was paused or narrowed, or the rights changed: what is under
    /// way stops at its next step, and Cua ends. Counted first, so that
    /// nothing started before goes on once this has begun.
    func stop() async {
        stops += 1
        halted.set()
        halted = Flag()
        setControl(nil)
        await cua.stop()
    }

    // The hands are in DeviceHands.swift; these stand here, where the
    // compiler finds them for ScreenAccess.
    func open(app: String?, file: String?, url: String?, who: ScreenWho) async throws -> ScreenOpened { try await opening(app: app, file: file, url: url, who: who) }
    func act(_ act: ScreenAct, who: ScreenWho) async throws -> (ScreenActed, Data?) { try await acting(act, who: who) }
    func release(who: ScreenWho, ended: Bool) async -> Bool { releasing(who: who, ended: ended) }
    func endControl() async { setControl(nil) }

    /// A look's number, kept with what it saw for the hands after it.
    func keep(_ look: CuaDriver.Look, of window: CuaDriver.Window, for who: String, find: String? = nil, follows: Int? = nil, after: Int? = nil) -> Int {
        let count = looks[who, default: 0] + 1
        looks[who] = count
        var mine = seen[who] ?? [:]
        mine[count] = ScreenSeen(look: count, window: window, cua: look, after: after ?? hands, follows: follows, find: find)
        // The last few are enough: only the newest of a window is used.
        for old in mine.keys.sorted().dropLast(Self.lookKept) { mine[old] = nil }
        seen[who] = mine
        newest[who, default: [:]][window.id] = count
        return count
    }

    static let lookKept = 8

    static func listed(_ elements: [CuaDriver.Element]) -> [ScreenElement] {
        elements.map {
            ScreenElement(i: $0.isShown ? ($0.parent ?? 0) : $0.index, role: $0.role, label: $0.label, value: $0.value, enabled: $0.isEnabled ? nil : false, depth: $0.depth, shown: $0.isShown ? true : nil)
        }
    }

    static func incomplete(_ seen: CuaDriver.Look) -> String? {
        ["timeout": "the app took too long to describe this window", "app_lookup_timeout": "the app is still starting or cannot be reached yet", "app_unresponsive": "the app is not responding"][seen.cutShort ?? ""]
    }

    // MARK: Rules

    /// Before Cua is asked anything. Gives the count of stops the work
    /// belongs to: taken after a stop for changed rights, so that the
    /// first request once they are given is not refused by that stop.
    func check() async throws -> Int {
        if person.isLocked() { throw DeviceFailure("locked") }
        try await rightsHold()
        return stops
    }

    /// Given or taken away: Cua works with what it had at its start, so it
    /// ends when they change.
    private func rightsHold() async throws {
        let rights = person.rights()
        if let before = lastRights, before != rights {
            lastRights = rights
            await stop()
        }
        lastRights = rights
        if !rights.accessibility { throw DeviceFailure("no-rights", "Accessibility") }
        if !rights.screenRecording { throw DeviceFailure("no-rights", "Screen Recording") }
    }

    /// Still as it was when the work began: not locked, rights unchanged,
    /// not stopped.
    func validate(_ stops: Int) async throws {
        try Task.checkCancellation()
        guard stops == self.stops else { throw DeviceFailure("stopped") }
        if person.isLocked() { throw DeviceFailure("locked") }
        try await rightsHold()
        guard stops == self.stops else { throw DeviceFailure("stopped") }
    }

    /// One call to Cua, unless the work was stopped meanwhile.
    func step<T>(_ stops: Int, _ work: () async throws -> T) async throws -> T {
        try Task.checkCancellation()
        guard stops == self.stops else { throw DeviceFailure("stopped") }
        let result: T
        do { result = try await work() } catch let failure as CuaDriver.Failure { throw DeviceFailure("failed", failure.text) }
        try Task.checkCancellation()
        guard stops == self.stops else { throw DeviceFailure("stopped") }
        return result
    }

    func visible() async throws -> [CuaDriver.Window] {
        let stops = try await check()
        let all = try await step(stops) { try await cua.windows() }
        try await validate(stops)
        return all.filter { !Self.isHidden($0) && $0.hasSize && !$0.isSystemMark }
            .enumerated().sorted { a, b in
                // In front first (Cua: higher is nearer), then the rest as Cua lists them.
                switch (a.element.isOnScreen ? a.element.order : nil, b.element.isOnScreen ? b.element.order : nil) {
                case let (x?, y?): x > y
                case (_?, nil): true
                case (nil, _?): false
                case (nil, nil): a.offset < b.offset
                }
            }.map(\.element)
    }

    /// Never shown to agents: somora's own windows, from which an agent
    /// could change what it may do, and those in which macOS asks the
    /// person. A window whose program cannot be told is not shown either.
    static func isHidden(_ window: CuaDriver.Window) -> Bool {
        if window.pid == getpid() { return true }
        guard let program = Program(window.pid) else { return true }
        if program.bundle?.hasPrefix("ai.somora.mac") == true || program.path.hasPrefix(Bundle.main.bundleURL.path(percentEncoded: false)) { return true }
        return program.is(loginWindow) || askingPrograms.contains { program.is($0) }
    }

    static func isAsking(_ window: CuaDriver.Window) -> Bool {
        Program(window.pid).map { program in askingPrograms.contains { program.is($0) } } ?? false
    }

    /// Who draws a window: its bundle, if it has one, and its program file.
    nonisolated struct Program {
        var bundle: String?
        var path: String

        init?(_ pid: Int32) {
            var buffer = [UInt8](repeating: 0, count: Int(MAXPATHLEN) * 4)
            let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
            guard length > 0 else { return nil }
            path = String(decoding: buffer.prefix(Int(length)), as: UTF8.self)
            bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
        }

        func `is`(_ owner: (bundle: String, name: String)) -> Bool {
            bundle == owner.bundle || (path as NSString).lastPathComponent == owner.name
        }
    }


    /// Cua's name for one agent's session; says nothing about it.
    static func session(_ who: String) -> String {
        "s" + SHA256.hash(data: Data(who.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
    }
}
