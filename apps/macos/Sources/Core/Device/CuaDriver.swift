import Foundation
import os

/// Cua Driver, which sees and uses the windows here for agents. The only
/// place in the app that knows it: what goes in and out of here is in
/// somora's terms. A newer Cua changes this file and nothing else.
///
/// It runs as a child of the app (`mcp --direct --embedded`), spoken to
/// in MCP: JSON-RPC, one message a line, over two pipes. Nobody else can
/// reach it. It starts when first needed and ends after ten minutes
/// without use, when asked to, and by itself when the app is gone.
actor CuaDriver {
    nonisolated struct Failure: Error, Equatable {
        var text: String
    }

    /// A window as Cua lists it.
    nonisolated struct Window: Equatable, Sendable {
        var id: Int
        var pid: Int32
        var app: String
        var title: String
        var isOnScreen: Bool
        /// Smaller is nearer the front; nil when not on screen.
        var order: Int?
        var hasSize: Bool
        /// Something macOS draws itself, such as the sign that the screen
        /// is being shared.
        var isSystemMark: Bool
        /// Where it is, in screen points from the top left.
        var bounds = Rect()
    }

    nonisolated struct Rect: Equatable, Sendable {
        var x = 0.0, y = 0.0, width = 0.0, height = 0.0
        var middle: (x: Double, y: Double) { (x + width / 2, y + height / 2) }
        func contains(_ px: Double, _ py: Double) -> Bool { px >= x && py >= y && px < x + width && py < y + height }
    }

    nonisolated struct Element: Equatable, Sendable {
        var index: Int
        var role: String
        var label: String?
        var value: String?
        var isEnabled: Bool
        var depth: Int
        var parent: Int?
        /// Text only shown: it cannot be used.
        var isShown: Bool
        var top: Double
        var left: Double
        var width = 0.0
        var height = 0.0
        /// Part of a web page in the window.
        var inWeb = false
        var isPassword = false
        var frame: Rect? { width > 0 && height > 0 ? Rect(x: left, y: top, width: width, height: height) : nil }
    }

    nonisolated struct Look: Sendable {
        var title: String
        var elements: [Element]
        var total: Int
        var isTruncated: Bool
        var picture: Data?
        var width: Int
        var height: Int
        /// Why Cua saw less than it should, in its words.
        var degraded: String?
        /// Why there is no picture: `px_window_not_found`, `px_capture_unavailable` …
        var pictureError: String?
        /// Why the list stopped early: `node_budget` (more elements than
        /// asked for), `timeout`, `app_lookup_timeout`, `app_unresponsive`.
        var cutShort: String?
        /// What an element is called in this look, for a hand to use it.
        var snapshot: String?
        /// Where the window was, in screen points.
        var bounds: Rect?
        /// The run of Cua that made it; its addresses mean nothing to another.
        var run = 0
        /// The whole window was described, in time.
        var isComplete: Bool { !isTruncated && cutShort == nil }
    }

    /// One element of one look, as a hand names it.
    nonisolated struct Token: Equatable, Sendable {
        var snapshot: String
        var row: Int
        var text: String { "\(snapshot):\(row)" }
    }

    /// A point in the window, in pixels of Cua's last picture of it.
    nonisolated struct Point: Equatable, Sendable {
        var x: Double
        var y: Double
    }

    /// What became of a hand, in somora's terms.
    nonisolated struct Outcome: Equatable, Sendable {
        enum Effect: String, Sendable {
            /// The app read the result back.
            case confirmed
            /// Some of it arrived.
            case partial
            /// Sent; nothing says whether it arrived.
            case unverifiable
            /// Sent; nothing seems to have changed.
            case suspectedNoop = "suspected_noop"
            /// Nothing was sent.
            case refused
        }
        var effect: Effect
        /// Why, when refused or cut short: Cua's code.
        var code: String?
        /// How many characters arrived, when it says.
        var delivered: Int?
        /// For text: whether the field took it as its value.
        var committed: String?
        var isFront = false
    }

    /// The program it started, and its windows.
    nonisolated struct Launched: Sendable {
        var pid: Int32
        var name: String
        var windows: [Window]
        var isRunning: Bool
    }

    static let idleLimit: Duration = .seconds(600)

    private let program: String
    private let hostBundle: String
    private let answerLimit: Duration
    private var child: Child?
    /// Started, not yet greeted.
    private var launching: Child?
    /// Counts the runs of Cua; a request's number counts across all of them.
    private var runs = 0
    /// Runs that were ended and may not have exited yet.
    private var ending: [Unchecked<Process>] = []
    /// Set when agents were stopped: a hand that had not reached Cua
    /// sends nothing (DeviceScreen.guarded).
    @TaskLocal static var halt: Flag?
    /// The session label of the agent's session a hand is for (DeviceScreen.session).
    @TaskLocal static var session: String?
    private var next = 0
    private var waiting: [Int: Waiting] = [:]
    private var starting: (run: Int, task: Task<Child, any Error>)?
    private var idle: Task<Void, Never>?

    /// `program`: the cua-driver in the app. `hostBundle`: whose rights it
    /// works with, the app's.
    /// `answerLimit`: how long one answer may take before this run of Cua
    /// counts as stuck; shorter only in tests.
    init(program: String, hostBundle: String, answerLimit: Duration = .seconds(25)) {
        self.program = program
        self.hostBundle = hostBundle
        self.answerLimit = answerLimit
    }

    var isRunning: Bool { child?.process.isRunning ?? false }

    // MARK: In somora's terms

    /// All windows, of every program, as Cua sees them.
    func windows() async throws -> [Window] {
        let result = try await call("list_windows", ["on_screen_only": false])
        // Not Cua's text in its place: it names every window, also those of macOS.
        guard let list = (result["structuredContent"] as? [String: Any])?["windows"] as? [[String: Any]] else { throw Failure(text: "Cua gave no list of windows.") }
        return list.compactMap { w in
            guard let id = Self.int(w["window_id"]), let pid = Self.int(w["pid"]) else { return nil }
            let bounds = w["bounds"] as? [String: Any] ?? [:]
            return Window(
                id: id, pid: Int32(pid), app: w["app_name"] as? String ?? "", title: w["title"] as? String ?? "",
                isOnScreen: w["is_on_screen"] as? Bool ?? false, order: Self.int(w["z_index"]),
                hasSize: (Self.double(bounds["width"]) ?? 0) > 1 && (Self.double(bounds["height"]) ?? 0) > 1,
                isSystemMark: w["kind"] is String, bounds: Self.rect(bounds))
        }
    }

    /// One window: its elements and, when wanted, a picture as JPEG whose
    /// longest side is at most `maxEdge` (0: as it is). `session` keeps the
    /// numbers of one agent's session apart from another's.
    func look(_ window: Window, find: String?, picture: Bool, maxEdge: Int, session: String) async throws -> Look {
        var arguments: [String: Any] = [
            "pid": Int(window.pid), "window_id": window.id, "tree_format": "elements", "max_elements": 250,
            "include_screenshot": picture, "screenshot_format": "jpeg", "max_image_dimension": max(0, maxEdge), "session": session,
        ]
        if let find, !find.isEmpty { arguments["query"] = find }
        let (result, run) = try await called("get_window_state", arguments)
        guard let state = result["structuredContent"] as? [String: Any] else { throw Failure(text: "Cua gave no answer about the window.") }
        let elements = (state["elements"] as? [[String: Any]] ?? []).compactMap { Self.element($0, isShown: false) }
        let shown = (state["observations"] as? [[String: Any]] ?? []).compactMap { Self.element($0, isShown: true) }
        let image = (result["content"] as? [[String: Any]] ?? []).first { $0["type"] as? String == "image" }
        return Look(
            title: state["window_title"] as? String ?? window.title,
            elements: Self.inOrder(elements, shown),
            total: Self.int(state["total_element_count"]) ?? elements.count,
            isTruncated: state["truncated"] as? Bool ?? false || state["observations_truncated"] as? Bool ?? false,
            picture: (image?["data"] as? String).flatMap { Data(base64Encoded: $0) },
            width: Self.int(state["screenshot_width"]) ?? 0, height: Self.int(state["screenshot_height"]) ?? 0,
            degraded: state["degraded_reason"] as? String,
            pictureError: (state["screenshot_error"] as? [String: Any])?["code"] as? String,
            cutShort: state["truncation_reason"] as? String ?? (state["observations_truncated"] as? Bool == true ? "node_budget" : nil),
            snapshot: state["snapshot_id"] as? String,
            bounds: (state["window_bounds"] as? [String: Any]).map(Self.rect),
            run: run)
    }

    // MARK: Hands

    /// A press with a mouse button, once or twice, on an element or at a
    /// point. `front`: the window comes forward for it and goes back.
    func press(_ window: Window, element: Token?, at point: Point?, button: String = "left", count: Int = 1, modifiers: [String] = [], front: Bool) async throws -> Outcome {
        var arguments = target(window, element, point, front)
        // One tool for every press since Cua 0.86.
        if button != "left" { arguments["button"] = button }
        if count != 1 { arguments["count"] = count }
        if !modifiers.isEmpty { arguments["modifier"] = modifiers }
        return try await hand("click", arguments, front: front)
    }

    /// Text where the element is, or where the window has its focus.
    func type(_ window: Window, element: Token?, at point: Point?, text: String, front: Bool) async throws -> Outcome {
        var arguments = target(window, element, point, front)
        arguments["text"] = text
        // Exactly as given: Cua would drop what looks like closing tags at the end.
        arguments["literal"] = true
        return try await hand("type_text", arguments, front: front)
    }

    /// An element's whole value: a text field's text, a slider's value,
    /// a dropdown's choice.
    func set(_ window: Window, element: Token, value: String) async throws -> Outcome {
        try await hand("set_value", ["element_token": element.text, "pid": Int(window.pid), "value": value], front: false)
    }

    /// One key, with modifiers or without: "return", "cmd+s".
    func key(_ window: Window, element: Token?, key: String, modifiers: [String], front: Bool) async throws -> Outcome {
        var arguments = target(window, element, nil, front)
        arguments["key"] = key
        // Chords too since Cua 0.86, which has no `hotkey` any more.
        if !modifiers.isEmpty { arguments["modifiers"] = modifiers }
        return try await hand("press_key", arguments, front: front)
    }

    /// A web page's dropdown, in front and in one call so that the window
    /// stays there: a real click on it (pixels of the last picture), the
    /// entry's name key by key, Return. Measured 2026-12-21: pressing it
    /// through Accessibility does not open it in a web view; Chrome's
    /// menu takes no text typed as a whole, only keys one by one (umlauts
    /// and ß too).
    func chooseInWeb(_ window: Window, at point: Point, value: String) async throws -> Outcome {
        let target: [String: Any] = ["pid": Int(window.pid), "window_id": window.id]
        let keys: [[String: Any]] = value.lowercased().map { ["tool": "press_key", "args": ["key": $0 == " " ? "space" : String($0)]] }
        let steps: [[String: Any]] = [["tool": "click", "args": ["x": point.x, "y": point.y]]] + keys + [["tool": "press_key", "args": ["key": "return"]]]
        var arguments = target.merging(["delivery_mode": "foreground", "delay_ms": 120, "steps": steps]) { a, _ in a }
        if let session = Self.session { arguments["session"] = session }
        let result = try await call("run_steps", arguments, refusalsToo: true)
        let state = result["structuredContent"] as? [String: Any] ?? [:]
        // Refused as a whole, before any step: Cua's usual answer says why.
        guard let steps = state["steps"] as? [[String: Any]], !steps.isEmpty else { return Self.outcome(result, front: true) }
        let failed = Self.int(state["failed_step"])
        // Not even the click went: nothing was sent. Why, the step says.
        if failed == 0 {
            let message = steps.first?["message"] as? String
            Logger(subsystem: "ai.somora.mac", category: "screen").notice("web dropdown refused: \(message ?? Self.text(of: result) ?? "", privacy: .public)")
            return Outcome(effect: .refused, code: Self.why(Self.code(message)), isFront: true)
        }
        return Outcome(effect: failed == nil ? .unverifiable : .partial, code: nil, isFront: true)
    }

    func scroll(_ window: Window, element: Token?, at point: Point?, direction: String, amount: Int, front: Bool) async throws -> Outcome {
        var arguments = target(window, element, point, front)
        arguments["direction"] = direction
        arguments["amount"] = amount
        return try await hand("scroll", arguments, front: front)
    }

    func drag(_ window: Window, from: Point, to: Point, modifiers: [String], front: Bool) async throws -> Outcome {
        var arguments = target(window, nil, nil, front)
        arguments["from_x"] = from.x
        arguments["from_y"] = from.y
        arguments["to_x"] = to.x
        arguments["to_y"] = to.y
        if !modifiers.isEmpty { arguments["modifier"] = modifiers }
        return try await hand("drag", arguments, front: front)
    }

    /// An item of the program's menu bar, by its path: ["File", "Save"].
    func menu(_ window: Window, path: [String], front: Bool) async throws -> Outcome {
        var arguments: [String: Any] = ["pid": Int(window.pid), "window_id": window.id, "path": path]
        if front { arguments["delivery_mode"] = "foreground" }
        return try await hand("invoke_menu", arguments, front: front)
    }

    /// The window comes forward and stays so, until somora puts back what
    /// was in front.
    func toFront(_ window: Window) async throws -> Outcome {
        try await hand("bring_to_front", ["pid": Int(window.pid), "window_id": window.id], front: true)
    }

    /// A program in front again, as it was before somora brought a window
    /// forward; with the window that was on top, when known.
    func toFront(pid: Int32, window: Int? = nil) async throws {
        var arguments: [String: Any] = ["pid": Int(pid)]
        if let window { arguments["window_id"] = window }
        _ = try await call("bring_to_front", arguments, refusalsToo: true)
    }

    /// A program, started or found running, in the background; with files
    /// or addresses for it to open.
    func launch(bundle: String?, name: String?, open urls: [String]) async throws -> Launched {
        var arguments: [String: Any] = [:]
        if let bundle { arguments["bundle_id"] = bundle } else if let name { arguments["name"] = name }
        if !urls.isEmpty { arguments["urls"] = urls }
        let result = try await call("launch_app", arguments)
        guard let state = result["structuredContent"] as? [String: Any], let pid = Self.int(state["pid"]) else { throw Failure(text: Self.text(of: result) ?? "Cua said nothing about the program.") }
        let windows = (state["windows"] as? [[String: Any]] ?? []).compactMap { w -> Window? in
            guard let id = Self.int(w["window_id"]) else { return nil }
            let bounds = w["bounds"] as? [String: Any] ?? [:]
            return Window(
                id: id, pid: Int32(pid), app: w["app_name"] as? String ?? "", title: w["title"] as? String ?? "",
                isOnScreen: w["is_on_screen"] as? Bool ?? false, order: Self.int(w["z_index"]),
                hasSize: (Self.double(bounds["width"]) ?? 0) > 1 && (Self.double(bounds["height"]) ?? 0) > 1,
                isSystemMark: w["kind"] is String, bounds: Self.rect(bounds))
        }
        // {requested, process_running, window_ready}, as 0.79.3 says it.
        let running = (state["launch_state"] as? [String: Any])?["process_running"] as? Bool ?? false
        return Launched(pid: Int32(pid), name: state["name"] as? String ?? name ?? "", windows: windows, isRunning: running)
    }

    /// The run of Cua now, if one runs.
    var run: Int? { child.flatMap { $0.isRetired ? nil : $0.run } }

    private func target(_ window: Window, _ element: Token?, _ point: Point?, _ front: Bool) -> [String: Any] {
        var arguments: [String: Any] = ["pid": Int(window.pid)]
        if let element {
            arguments["element_token"] = element.text
            // In front Cua needs the window; with an element it must be that one's.
            if front { arguments["window_id"] = window.id }
        } else {
            arguments["window_id"] = window.id
            if let point {
                arguments["x"] = point.x
                arguments["y"] = point.y
            }
        }
        if front { arguments["delivery_mode"] = "foreground" }
        return arguments
    }

    /// Why nothing was sent, in somora's words; Cua's own code when there
    /// is none for it.
    static func why(_ code: String?) -> String {
        switch code ?? "" {
        case "background_unavailable", "select_menu_would_raise_window", "popup_menu_would_raise_window", "context_menu_would_raise_window", "foreground_required", "browser_field_needs_keystrokes": "needs-front"
        case "user_busy": "person-busy"
        case "target_focus_unconfirmed": "no-focus"
        case "menu_path_unavailable", "menu_item_disabled", "menu_path_ambiguous": "no-menu-item"
        case "invalid_element_token", "stale_element_token", "stale_revision": "stale"
        case "screen_locked": "locked"
        case "automation_consent_required", "file_name_needs_rename": "not-here"
        case "": "refused"
        default: code!
        }
    }

    /// A hand and what became of it. A refusal is an outcome, not a
    /// failure: it says that nothing was sent.
    private func hand(_ tool: String, _ arguments: [String: Any], front: Bool) async throws -> Outcome {
        var arguments = arguments
        // Cua's pictures and snapshots belong to the session that read them.
        if let session = Self.session { arguments["session"] = session }
        let result = try await call(tool, arguments, refusalsToo: true)
        return Self.outcome(result, front: front)
    }

    /// Cua's answer to a hand in somora's terms. Anything it does not say
    /// clearly counts as sent, never as done or as nothing sent.
    static func outcome(_ result: [String: Any], front: Bool) -> Outcome {
        let state = result["structuredContent"] as? [String: Any] ?? [:]
        let delivery = state["delivery"] as? [String: Any]
        let isFront = front || delivery?["mode"] as? String == "foreground"
        if let refusal = state["refusal"] as? [String: Any] {
            return Outcome(effect: .refused, code: why(refusal["code"] as? String), isFront: isFront)
        }
        let effect = (state["effect"] as? String).flatMap(Outcome.Effect.init(rawValue:))
        let errorCode = (state["error"] as? [String: Any])?["code"] as? String
        var code = errorCode.map(why)
        // A refusal of input in the background (type_text, a field without
        // focus, a disabled control) has its code beside the effect, not in
        // `refusal` (0.79.3): "background_unavailable", "target_focus_unconfirmed".
        if effect == .refused { code = why(errorCode ?? state["code"] as? String) }
        guard let effect else { return Outcome(effect: .unverifiable, code: code, isFront: isFront) }
        // An error beside a confirmation is no confirmation.
        if effect == .confirmed, result["isError"] as? Bool == true { return Outcome(effect: .unverifiable, code: code, delivered: int(delivery?["delivered_count"]), isFront: isFront) }
        return Outcome(effect: effect, code: code, delivered: int(delivery?["delivered_count"]), committed: state["committed"] as? String, isFront: isFront)
    }

    /// The code in front of Cua's reason, such as `screen_locked` in
    /// "screen_locked: window_id …".
    static func code(_ degraded: String?) -> String? {
        degraded.flatMap { $0.split(separator: ":", maxSplits: 1).first }.map { $0.trimmingCharacters(in: .whitespaces) }.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// Shown text goes right after the element it belongs to, top to
    /// bottom; what belongs to nothing listed comes last.
    static func inOrder(_ elements: [Element], _ shown: [Element]) -> [Element] {
        let byParent = Dictionary(grouping: shown.sorted { ($0.top, $0.left) < ($1.top, $1.left) }) { $0.parent ?? -1 }
        var out: [Element] = []
        var placed = Set<Int>()
        for element in elements {
            out.append(element)
            if let rows = byParent[element.index], placed.insert(element.index).inserted { out += rows }
        }
        for (parent, rows) in byParent where !placed.contains(parent) { out += rows }
        return out
    }

    private static func element(_ e: [String: Any], isShown: Bool) -> Element? {
        guard let role = e["role"] as? String else { return nil }
        let index = int(e["element_index"])
        if !isShown && index == nil { return nil }
        let label = [e["label"], e["title"], e["description"]].lazy.compactMap { $0 as? String }.first { !$0.isEmpty }
        var value: String?
        switch e["value"] {
        case let text as String: value = text
        case let flag as Bool: value = flag ? "1" : "0"
        case let number as NSNumber: value = number.stringValue
        default: value = nil
        }
        if value == label || value?.isEmpty == true { value = nil }
        let frame = e["frame"] as? [String: Any] ?? [:]
        return Element(
            index: index ?? -1, role: role, label: label.map(short), value: value.map(short),
            isEnabled: e["enabled"] as? Bool ?? true, depth: int(e["depth"]) ?? 0, parent: int(e["parent_index"]), isShown: isShown,
            top: double(frame["y"]) ?? 0, left: double(frame["x"]) ?? 0,
            width: double(frame["w"]) ?? 0, height: double(frame["h"]) ?? 0,
            inWeb: e["in_web_content"] as? Bool ?? false, isPassword: e["is_password"] as? Bool ?? (role == "AXSecureTextField"))
    }

    private static func rect(_ b: [String: Any]) -> Rect {
        Rect(x: double(b["x"]) ?? 0, y: double(b["y"]) ?? 0, width: double(b["width"]) ?? 0, height: double(b["height"]) ?? 0)
    }

    /// Long labels cut short: a mail's whole text is not a label.
    private static func short(_ text: String) -> String {
        let line = text.replacing(/\s+/, with: " ")
        return line.count > 200 ? "\(line.prefix(200))…" : line
    }

    private static func int(_ any: Any?) -> Int? { (any as? NSNumber)?.intValue ?? (any as? Int) }
    private static func double(_ any: Any?) -> Double? { (any as? NSNumber)?.doubleValue ?? (any as? Double) }

    private static func text(of result: [String: Any]) -> String? {
        (result["content"] as? [[String: Any]])?.compactMap { $0["text"] as? String }.first { !$0.isEmpty }
    }

    // MARK: The child

    /// One run of Cua. Everything that comes back carries the run it
    /// belongs to: what a stopped run says late is dropped.
    private nonisolated final class Child: @unchecked Sendable {
        let run: Int
        let process: Process
        let input: FileHandle
        /// Writes go here and not on the actor: a Cua that reads nothing
        /// must not hold up a stop.
        let writer: DispatchQueue
        private let lock = NSLock()
        private var retired = false
        init(run: Int, process: Process, input: FileHandle) {
            self.run = run
            self.process = process
            self.input = input
            writer = DispatchQueue(label: "ai.somora.cua.write.\(run)")
        }
        var isRetired: Bool { lock.withLock { retired } }
        func retire() { lock.withLock { retired = true } }
    }

    /// One request on its way; a write that has not happened yet looks
    /// here first.
    private nonisolated final class Ticket: @unchecked Sendable {
        private let lock = NSLock()
        private var over = false
        var isOver: Bool { lock.withLock { over } }
        func end() { lock.withLock { over = true } }
    }

    private nonisolated struct Waiting {
        let run: Int
        let answer: CheckedContinuation<Data, any Error>
        let ticket: Ticket
        var limit: Task<Void, Never>?
    }

    /// More waiting than this, and Cua is stuck rather than busy.
    private static let mostWaiting = 8

    /// Ends it. Asked to, after a pause, or when the rights changed.
    /// Returns once every Cua that was ended has exited, at most after a second.
    func gone() async {
        let until = ContinuousClock.now + .seconds(1)
        while ending.contains(where: { $0.value.isRunning }), ContinuousClock.now < until { try? await Task.sleep(for: .milliseconds(20)) }
        ending.removeAll { !$0.value.isRunning }
    }

    func stop() {
        idle?.cancel()
        idle = nil
        starting = nil
        for old in [child, launching].compactMap({ $0 }) { retire(old, "Cua was stopped.") }
    }

    /// Fails what waits on this run and ends it: without its input Cua
    /// ends by itself, and what does not is ended a moment later.
    private func retire(_ old: Child, _ why: String) {
        if child === old { child = nil }
        if launching === old { launching = nil }
        old.retire()
        for (id, wait) in waiting where wait.run == old.run {
            waiting[id] = nil
            wait.ticket.end()
            wait.limit?.cancel()
            wait.answer.resume(throwing: Failure(text: why))
        }
        // Behind writes that are queued; they see the run is over and skip.
        old.writer.async { try? old.input.close() }
        let process = Unchecked(old.process)
        ending.removeAll { !$0.value.isRunning || $0.value === old.process }
        ending.append(process)
        Task.detached {
            try? await Task.sleep(for: .milliseconds(300))
            if process.value.isRunning { kill(process.value.processIdentifier, SIGKILL) }
        }
    }

    /// `refusalsToo`: an answer that is an error comes back as it is, for
    /// a hand to read what it says.
    private func call(_ tool: String, _ arguments: [String: Any], refusalsToo: Bool = false) async throws -> [String: Any] {
        try await called(tool, arguments, refusalsToo: refusalsToo).result
    }

    /// The answer, and the run of Cua that gave it.
    private func called(_ tool: String, _ arguments: [String: Any], refusalsToo: Bool = false) async throws -> (result: [String: Any], run: Int) {
        try Task.checkCancellation()
        if Self.halt?.isSet == true { throw Failure(text: "Cua was stopped.") }
        let child = try await ready()
        try Task.checkCancellation()
        // Checked here, where a stop cannot come between it and the write.
        if Self.halt?.isSet == true { throw Failure(text: "Cua was stopped.") }
        let answer = try await send(child, "tools/call", ["name": tool, "arguments": arguments])
        guard let object = try? JSONSerialization.jsonObject(with: answer) as? [String: Any] else { throw Failure(text: "Cua answered something unreadable.") }
        if let error = object["error"] as? [String: Any] { throw Failure(text: error["message"] as? String ?? "Cua refused.") }
        let result = object["result"] as? [String: Any] ?? [:]
        if result["isError"] as? Bool == true, !refusalsToo { throw Failure(text: Self.text(of: result) ?? "Cua refused.") }
        return (result, child.run)
    }

    /// The running Cua, started first when there is none.
    private func ready() async throws -> Child {
        if let child, child.process.isRunning, !child.isRetired { return child }
        if let starting { return try await starting.task.value }
        if let child { retire(child, "Cua ended.") }
        runs += 1
        let run = runs
        let start = Task { try await self.launch(run) }
        starting = (run, start)
        defer { if starting?.run == run { starting = nil } }
        return try await start.value
    }

    /// Started and greeted, or nothing: a Cua that does not answer the
    /// greeting is ended, not used.
    private func launch(_ run: Int) async throws -> Child {
        guard starting?.run == run else { throw Failure(text: "Cua was stopped.") }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: program)
        process.arguments = ["mcp", "--direct", "--embedded", "--host-bundle-id", hostBundle]
        // Nothing goes to Cua's makers, nothing looks for updates; none of
        // the person's own Cua settings apply.
        var environment = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("CUA_") }
        environment["CUA_DRIVER_RS_TELEMETRY_ENABLED"] = "false"
        environment["CUA_TELEMETRY_ENABLED"] = "false"
        environment["CUA_DRIVER_RS_UPDATE_CHECK"] = "false"
        process.environment = environment
        let toCua = Pipe(), fromCua = Pipe()
        process.standardInput = toCua
        process.standardOutput = fromCua
        // What Cua says about itself can name windows; it goes nowhere.
        process.standardError = FileHandle.nullDevice
        // A write to a Cua that has gone must fail, not end the app.
        guard fcntl(toCua.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw Failure(text: "Cua could not be started: no safe pipe.") }
        do { try process.run() } catch { throw Failure(text: "Cua could not be started: \(error.localizedDescription)") }
        let child = Child(run: run, process: process, input: toCua.fileHandleForWriting)
        launching = child
        let reading = Unchecked(fromCua.fileHandleForReading)
        Thread.detachNewThread { [weak self] in Self.read(reading.value, self, child) }
        do {
            let hello = try await send(child, "initialize", ["protocolVersion": "2025-06-18", "capabilities": [String: Any](), "clientInfo": ["name": "somora", "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"]])
            let answer = try? JSONSerialization.jsonObject(with: hello) as? [String: Any]
            guard answer?["result"] is [String: Any] else { throw Failure(text: "Cua did not accept the greeting.") }
            guard starting?.run == run, launching === child else { throw Failure(text: "Cua was stopped.") }
        } catch {
            retire(child, "Cua could not be started.")
            throw error
        }
        launching = nil
        self.child = child
        write(child, try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "method": "notifications/initialized"]), ticket: Ticket(), id: nil)
        keepFor(child)
        return child
    }

    private func send(_ child: Child, _ method: String, _ params: [String: Any]) async throws -> Data {
        // Retired between being handed out and now.
        guard !child.isRetired, child === self.child || child === launching else { throw Failure(text: "Cua was stopped.") }
        guard waiting.count < Self.mostWaiting else { throw Failure(text: "Cua is not keeping up; try again shortly.") }
        // Never used twice, across runs too.
        next += 1
        let id = next
        let data = try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": id, "method": method, "params": params] as [String: Any])
        idle?.cancel()
        defer { if self.child === child { keepFor(child) } }
        let ticket = Ticket()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { answer in
                let limit = Task {
                    try? await Task.sleep(for: self.answerLimit)
                    // Cua answers one after the other: one that hangs holds
                    // up every other, so this run is over.
                    if !Task.isCancelled, self.waiting[id]?.run == child.run { self.retire(child, "Cua did not answer in time.") }
                }
                waiting[id] = Waiting(run: child.run, answer: answer, ticket: ticket, limit: limit)
                // Cancelled before it was even registered.
                if ticket.isOver { return settle(id, run: child.run, .failure(CancellationError())) }
                write(child, data, ticket: ticket, id: id)
            }
        } onCancel: {
            // Not written yet: it never will be. Written: its answer is dropped.
            ticket.end()
            Task { await self.settle(id, run: child.run, .failure(CancellationError())) }
        }
    }

    private func write(_ child: Child, _ data: Data, ticket: Ticket, id: Int?) {
        child.writer.async { [weak self] in
            guard !child.isRetired, !ticket.isOver else { return }
            do { try child.input.write(contentsOf: data + Data("\n".utf8)) } catch {
                guard let id else { return }
                Task { await self?.settle(id, run: child.run, .failure(Failure(text: "Cua has ended."))) }
            }
        }
    }

    /// The one way a request ends: by its answer or a failed write,
    /// whichever is first, and only for its own run.
    private func settle(_ id: Int, run: Int, _ outcome: Result<Data, any Error>) {
        guard let wait = waiting[id], wait.run == run else { return }
        waiting[id] = nil
        wait.ticket.end()
        wait.limit?.cancel()
        wait.answer.resume(with: outcome)
    }

    private func ended(_ child: Child) {
        let status = child.process.terminationStatus, bySignal = child.process.terminationReason == .uncaughtSignal
        retire(child, "Cua ended (\(bySignal ? "signal" : "code") \(status)).")
    }

    /// Ends this run once it has not been used for a while.
    private func keepFor(_ child: Child) {
        idle?.cancel()
        idle = Task {
            try? await Task.sleep(for: Self.idleLimit)
            if !Task.isCancelled, self.child === child, self.waiting.isEmpty { self.stop() }
        }
    }

    /// One message a line; answers by their number.
    private nonisolated static func read(_ handle: FileHandle, _ driver: CuaDriver?, _ child: Child) {
        var buffer = Data()
        while true {
            let piece = handle.availableData
            if piece.isEmpty { break }
            buffer.append(piece)
            while let end = buffer.firstIndex(of: 10) {
                let line = Data(buffer[buffer.startIndex..<end])
                buffer = Data(buffer[(end + 1)...])
                guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any], let id = object["id"] as? Int else { continue }
                Task { await driver?.settle(id, run: child.run, .success(line)) }
            }
        }
        child.process.waitUntilExit()
        Task { await driver?.ended(child) }
    }
}

/// A Process or a pipe's end handed between threads; each is used by one
/// of them at a time.
nonisolated struct Unchecked<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}
