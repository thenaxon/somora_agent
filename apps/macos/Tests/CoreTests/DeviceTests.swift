import Foundation
import Testing
@testable import SomoraCore

/// A folder of its own per test, under its real path.
private func folder() throws -> String {
    let url = URL.temporaryDirectory.appending(path: "somora-device-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return try DeviceFiles.resolve(url.path(percentEncoded: false))
}

/// Collects what is sent.
private actor Sink {
    private(set) var parts: [UInt8: Data] = [:]
    /// The code of a failure, else the kind of answer.
    private(set) var answers: [UInt32: String] = [:]
    private(set) var deeds: [DeviceDeed] = []
    func add(_ channel: UInt8, _ data: Data) { parts[channel, default: Data()].append(data) }
    func take(_ message: DeviceHost.Message) {
        switch message {
        case .text(let text):
            let answer = (try? JSONSerialization.jsonObject(with: text)) as? [String: Any] ?? [:]
            answers[UInt32(answer["id"] as? Int ?? 0)] = answer["code"] as? String ?? answer["t"] as? String ?? ""
        case .data(let frame):
            if let (_, channel, data) = DeviceProtocol.parse(frame) { add(channel, data) }
        }
    }
    func note(_ deed: DeviceDeed) { deeds.append(deed) }
    func text(_ channel: UInt8) -> String { String(decoding: parts[channel] ?? Data(), as: UTF8.self) }
    func code(_ id: UInt32) -> String? { answers[id] }
}

private func temporaryJobs() -> DeviceJobs {
    let root = URL.temporaryDirectory.appending(path: "somora jobs-\(UUID().uuidString)")
    return DeviceJobs(records: root.appending(path: "records"), output: root.appending(path: "out"))
}

private func until(_ seconds: Double = 10, _ condition: () async -> Bool) async -> Bool {
    let end = Date.now.addingTimeInterval(seconds)
    while Date.now < end {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return await condition()
}

@Suite struct DeviceWire {
    @Test func frames() {
        let frame = DeviceProtocol.frame(0x0102_0304, 2, Data("hi".utf8))
        #expect([UInt8](frame) == [1, 2, 3, 4, 2, 104, 105])
        // A slice, as it comes from the line.
        let back = DeviceProtocol.parse((Data([9]) + frame).dropFirst())
        #expect(back?.id == 0x0102_0304 && back?.channel == 2 && back.map { Data($0.data) } == Data("hi".utf8))
        #expect(DeviceProtocol.parse(Data([1, 2, 3])) == nil)
    }

    @Test func messages() throws {
        func read(_ text: String) throws -> ServerMessage { try JSONDecoder().decode(ServerMessage.self, from: Data(text.utf8)) }
        guard case .open(let request) = try read(#"{"t":"open","id":7,"op":"run","agent":"ada","command":"ls","timeoutMs":60000,"terminal":{"cols":80,"rows":24},"more":1}"#) else { Issue.record("not an open"); return }
        #expect(request.id == 7 && request.command == "ls" && request.terminal == TerminalSize(cols: 80, rows: 24) && request.session == nil)
        guard case .resize(3, TerminalSize(cols: 1, rows: 2)) = try read(#"{"t":"resize","id":3,"cols":1,"rows":2}"#) else { Issue.record("not a resize"); return }
        guard case .unknown = try read(#"{"t":"later"}"#) else { Issue.record("not unknown"); return }
    }

    @Test func names() {
        #expect(ThisMac.suggestedName("Adas MacBook Pro") == "macbook")
        #expect(ThisMac.suggestedName("Büro Rechner (2)") == "buro-rechner-2")
        #expect(ThisMac.suggestedName("Mac\u{a0}Studio von Ada") == "mac-studio" && ThisMac.suggestedName("MacStudio von Ada") == "mac-studio")
        #expect(ThisMac.suggestedName("Mini Mac") == "mini-mac")
        #expect(ThisMac.suggestedName("!!") == "mac")
        #expect(ThisMac.isName("mac-studio_2") && !ThisMac.isName("a b") && !ThisMac.isName(""))
        #expect(ThisMac.mark("abc-1 ") == ThisMac.mark("ABC-1"))
        // As the server computes it.
        #expect(ThisMac.mark("ABC-1").hasPrefix("c69f0fdc55413535"))
    }

    @Test func privateWays() {
        #expect(PrivateLine.leads(to: URL(string: "https://somora.example")!))
        #expect(PrivateLine.leads(to: URL(string: "http://127.0.0.1:18737")!))
        #expect(PrivateLine.leads(to: URL(string: "http://localhost:18737")!))
        #expect(!PrivateLine.leads(to: URL(string: "http://192.0.2.7:18737")!))
        // Connected to is what was checked, not a name that is asked again.
        #expect(PrivateLine.way(to: URL(string: "http://127.0.0.1:18737")!)?.absoluteString == "http://127.0.0.1:18737")
        #expect(["127.0.0.1", "[::1]", "::1"].contains(PrivateLine.way(to: URL(string: "http://localhost:18737")!)?.host() ?? ""))
        #expect(PrivateLine.way(to: URL(string: "https://somora.example")!)?.host() == "somora.example")
        #expect(PrivateLine.source(to: "127.0.0.1") == "127.0.0.1" && PrivateLine.source(to: "::1") == "::1")
        #expect(PrivateLine.isTailscale("100.64.0.1") && !PrivateLine.isTailscale("100.128.0.1") && !PrivateLine.isTailscale("100.63.1.1"))
    }
}

@Suite struct DeviceFileAccess {
    @Test func writing() throws {
        let root = try folder(), file = "\(root)/a.txt"
        try DeviceFiles.write(file, Data("one\n".utf8), mode: "create", permissions: nil)
        #expect(throws: DeviceFailure.self) { try DeviceFiles.write(file, Data(), mode: "create", permissions: nil) }
        try DeviceFiles.write(file, Data("two\n".utf8), mode: "append", permissions: nil)
        #expect(try String(contentsOfFile: file, encoding: .utf8) == "one\ntwo\n")
        // Replacing keeps the rights it is told and follows a link.
        try FileManager.default.createSymbolicLink(atPath: "\(root)/link", withDestinationPath: "a.txt")
        try DeviceFiles.write("\(root)/link", Data("three".utf8), mode: "replace", permissions: 0o640)
        #expect(try String(contentsOfFile: file, encoding: .utf8) == "three")
        #expect(try DeviceFiles.about(file).mode & 0o777 == 0o640)
        try DeviceFiles.write(file, Data("three".utf8), mode: "replace", permissions: nil)
        #expect(try DeviceFiles.about(file).mode & 0o777 == 0o640)
        #expect(try DeviceFiles.list(root).map(\.name).sorted() == ["a.txt", "link"])
        #expect(try DeviceFiles.resolve("\(root)/link") == file)
    }

    /// The person paused while macOS held the call.
    @Test func noLongerWanted() throws {
        let root = try folder(), file = "\(root)/a.txt"
        try "old".write(toFile: file, atomically: true, encoding: .utf8)
        func over() throws { throw DeviceFailure("stopped") }
        #expect(throws: DeviceFailure.self) { try DeviceFiles.write(file, Data("new".utf8), mode: "replace", permissions: nil, over) }
        #expect(throws: DeviceFailure.self) { try DeviceFiles.write(file, Data("new".utf8), mode: "append", permissions: nil, over) }
        #expect(throws: DeviceFailure.self) { try DeviceFiles.write("\(root)/b", Data("new".utf8), mode: "create", permissions: nil, over) }
        #expect(throws: DeviceFailure.self) { try DeviceFiles.makeFolder("\(root)/c", over) }
        #expect(try String(contentsOfFile: file, encoding: .utf8) == "old")
        #expect(try DeviceFiles.list(root).map(\.name) == ["a.txt"])
    }

    @Test func problems() throws {
        let root = try folder()
        func code(_ work: () throws -> Void) -> String? { do { try work(); return nil } catch { return (error as? DeviceFailure)?.code } }
        #expect(code { _ = try DeviceFiles.about("\(root)/none") } == "ENOENT")
        #expect(code { _ = try DeviceFiles.resolve("\(root)/none") } == "ENOENT")
        #expect(code { _ = try DeviceFiles.openForReading(root) } == "EISDIR")
        #expect(code { _ = try DeviceFiles.about("relative") } == "bad-path")
        #expect(mkfifo("\(root)/pipe", 0o600) == 0)
        #expect(code { _ = try DeviceFiles.openForReading("\(root)/pipe") } == "not-a-file")
        try FileManager.default.createSymbolicLink(atPath: "\(root)/dead", withDestinationPath: "\(root)/nowhere")
        #expect(code { try DeviceFiles.write("\(root)/dead", Data(), mode: "replace", permissions: nil) } == "ENOENT")
        try DeviceFiles.makeFolder("\(root)/x/y/z")
        try DeviceFiles.makeFolder("\(root)/x/y/z")
        #expect(try DeviceFiles.resolve("\(root)/x/y/z") == "\(root)/x/y/z")
    }

    /// The keys and the level stand in folders named after the app.
    @Test func ownFolders() throws {
        let root = try folder(), own = "\(root)/ai.somora.mac.debug"
        for path in [own, "\(root)/x"] { try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true) }
        try "secret".write(toFile: "\(own)/keys.json", atomically: true, encoding: .utf8)
        try FileManager.default.createSymbolicLink(atPath: "\(root)/innocent", withDestinationPath: own)
        func isClosed(_ work: () throws -> Void) -> Bool { do { try work(); return false } catch { return (error as? DeviceFailure)?.code == "app-files" } }
        for path in ["\(own)/keys.json", "\(root)/AI.Somora.MAC.debug/keys.json", "\(root)/innocent/keys.json", "\(root)/x/../innocent/keys.json", "\(root)/innocent/new.json"] {
            #expect(isClosed { _ = try DeviceFiles.openForReading(path) }, "\(path)")
            #expect(isClosed { try DeviceFiles.write(path, Data(), mode: "replace", permissions: nil) }, "\(path)")
        }
        #expect(isClosed { _ = try DeviceFiles.list("\(root)/innocent") })
        #expect(isClosed { _ = try DeviceFiles.about("/Users/ada/Library/Preferences/ai.somora.mac.plist") })
    }
}

@Suite(.timeLimit(.minutes(1))) struct DeviceCommands {
    private func run(_ command: String, _ terminal: TerminalSize? = nil, timeout: Int? = nil, maxOutput: Int? = nil) async throws -> (DeviceCommand.Result, String, String) {
        let sink = Sink()
        let result = try await DeviceCommand("/bin/sh", ["-c", command], folder: "/private/tmp", terminal: terminal, timeout: timeout, maxOutput: maxOutput).run { await sink.add($0, $1) }
        return (result, await sink.text(1), await sink.text(2))
    }

    @Test func resultAndOutput() async throws {
        let (result, out, errors) = try await run("pwd; echo bad >&2; exit 3")
        #expect(result == .init(code: 3) && out == "/private/tmp\n" && errors == "bad\n")
        #expect(try await run("kill -TERM $$").0.signal == "TERM")
        // No terminal, no open input: a command that reads does not wait.
        #expect(try await run("cat; test -t 0 || echo none").1 == "none\n")
    }

    @Test func largeOutput() async throws {
        let (result, out, _) = try await run("head -c 3000000 /dev/zero | tr '\\0' x")
        #expect(result.code == 0 && out.count == 3_000_000)
        let (cut, short, _) = try await run("head -c 3000000 /dev/zero | tr '\\0' x; exit 5", maxOutput: 100_000)
        #expect(cut.truncated && cut.code == 5 && short.count == 100_000)
    }

    @Test func timeLimitReachesEverything() async throws {
        let mark = "/private/tmp/somora-late-\(UUID().uuidString)"
        let start = Date.now
        let (result, out, _) = try await run("echo begun; (sleep 1; touch \(mark)) & sleep 30", timeout: 300)
        #expect(result.ended == "timeout" && out == "begun\n" && Date.now.timeIntervalSince(start) < 2)
        try await Task.sleep(for: .seconds(1.2))
        #expect(!FileManager.default.fileExists(atPath: mark))
    }

    @Test func leftInTheBackground() async throws {
        let start = Date.now
        let (result, out, _) = try await run("sleep 6 & echo done")
        #expect(result == .init(code: 0, ended: "held-open") && out == "done\n")
        #expect((2.5..<5).contains(Date.now.timeIntervalSince(start)))
    }

    @Test func stopping() async throws {
        let mark = "/private/tmp/somora-stop-\(UUID().uuidString)"
        // Deaf to the polite way.
        let command = DeviceCommand("/bin/sh", ["-c", "trap '' TERM; sleep 2; sleep 2; touch \(mark)"], folder: "/")
        async let result = command.run { _, _ in }
        try await Task.sleep(for: .milliseconds(200))
        let start = Date.now
        command.stop()
        #expect(try await result.signal == "KILL" && Date.now.timeIntervalSince(start) < 2)
        try await Task.sleep(for: .seconds(4))
        #expect(!FileManager.default.fileExists(atPath: mark))
        let early = DeviceCommand("/bin/sh", ["-c", "touch \(mark)"], folder: "/")
        early.stop()
        await #expect(throws: DeviceFailure("stopped")) { try await early.run { _, _ in } }
    }

    @Test func missing() async throws {
        await #expect(throws: DeviceFailure.self) { try await DeviceCommand("/bin/none", [], folder: "/").run { _, _ in } }
        await #expect(throws: DeviceFailure("ENOENT", "No such folder: /none")) { try await DeviceCommand("/bin/sh", [], folder: "/none").run { _, _ in } }
    }

    @Test func terminal() async throws {
        let (result, out, _) = try await run("test -t 0 && test -t 1 && stty size; tty; ps -o tty= -p $$", TerminalSize(cols: 91, rows: 33))
        let lines = out.split(whereSeparator: \.isNewline)
        #expect(result.code == 0 && lines.count == 3 && lines[0] == "33 91")
        // Its own terminal, which Ctrl-C needs.
        #expect(lines.last.map { "/dev/" + ($0.hasPrefix("tty") ? "" : "tty") + $0.trimmingCharacters(in: .whitespaces) } == lines[1].description)
    }

    /// All of it arrives, however slowly it is taken away.
    @Test func slowLine() async throws {
        let sink = Sink()
        let result = try await DeviceCommand(shell: "head -c 130000 /dev/zero", folder: "/").run { channel, data in
            try? await Task.sleep(for: .seconds(2.5))
            await sink.add(channel, data)
        }
        #expect(result.code == 0 && result.ended == nil)
        #expect(await sink.parts[1]?.count == 130_000)
    }

    @Test func typing() async throws {
        let sink = Sink()
        let command = DeviceCommand("/bin/cat", [], folder: "/", terminal: TerminalSize(cols: 80, rows: 24))
        async let result = command.run { await sink.add($0, $1) }
        command.write(Data("hello\r".utf8))
        #expect(await until { await sink.text(1).contains("hello\r\nhello") })
        command.write(Data([3]))
        #expect(try await result.signal == "INT")
    }

    @Test func manyAtOnce() async throws {
        let before = try FileManager.default.contentsOfDirectory(atPath: "/dev/fd").count
        try await withThrowingTaskGroup(of: Bool.self) { group in
            for n in 0..<60 { group.addTask { let (r, out, _) = try await self.run("sleep 0.0\(n % 10); echo \(n)"); return r.code == 0 && out == "\(n)\n" } }
            for try await ok in group { #expect(ok) }
        }
        #expect(await until { ((try? FileManager.default.contentsOfDirectory(atPath: "/dev/fd").count) ?? 0) <= before + 5 })
    }

    @Test func surroundings() {
        let plain = DeviceCommand.environment(terminal: false), terminal = DeviceCommand.environment(terminal: true)
        #expect(plain["TERM"] == nil && terminal["TERM"] == "xterm-256color" && plain["HOME"] != nil)
        #expect(plain["LANG"] == "en_US.UTF-8" && !plain.keys.contains { $0.hasPrefix("LC_") })
    }
}

private actor FakeScreen: ScreenAccess {
    private(set) var asked: [String] = []
    private(set) var stopped = false
    let slow: Bool
    let slowStop: Bool
    init(slow: Bool = false, slowStop: Bool = false) {
        self.slow = slow
        self.slowStop = slowStop
    }
    func windows(app: String?) async throws -> [ScreenWindow] {
        asked.append("windows")
        return [ScreenWindow(id: 41, app: "Forms", title: "New Entry", front: true, onScreen: true)]
    }
    func look(_ window: Int, find: String?, picture: Bool, maxEdge: Int, who: String) async throws -> (ScreenLook, Data?) {
        asked.append("look \(window) \(maxEdge) \(who)")
        // Deaf to cancelling, as a look already on its way would be.
        if slow { await withCheckedContinuation { done in DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { done.resume() } } }
        return (ScreenLook(window: .init(id: window, app: "Forms", title: "New Entry"), look: 1, elements: [], total: 0, truncated: false, picture: .init(width: 4, height: 3)), Data(count: 150_000))
    }
    func stop() async {
        if slowStop { try? await Task.sleep(for: .milliseconds(300)) }
        stopped = true
        asked.append("stop")
    }
    func open(app: String?, file: String?, url: String?, who: ScreenWho) async throws -> ScreenOpened {
        asked.append("open \(app ?? "") \(who.turn ?? "-")")
        return ScreenOpened(outcome: "done", app: app ?? "", windows: [])
    }
    func act(_ act: ScreenAct, who: ScreenWho) async throws -> (ScreenActed, Data?) {
        asked.append("act \(act.verb) \(act.element ?? "") \(who.turn ?? "-")")
        guard who.turn != nil else { throw DeviceFailure("no-turn") }
        return (ScreenActed(outcome: "sent", arrived: act.text.map { $0.count - 2 }, of: act.text?.count, front: act.front, app: "Forms"), nil)
    }
    func release(who: ScreenWho, ended: Bool) async -> Bool {
        asked.append("release \(who.turn ?? "-")")
        return who.turn != nil
    }
    func endControl() async { asked.append("end") }
}

@Suite struct CuaParts {
    private func element(_ index: Int, parent: Int? = nil, top: Double = 0, shown: Bool = false) -> CuaDriver.Element {
        CuaDriver.Element(index: index, role: shown ? "AXStaticText" : "AXGroup", label: "\(index)", value: nil, isEnabled: true, depth: 0, parent: parent, isShown: shown, top: top, left: 0)
    }

    @Test func degradedCodes() {
        #expect(CuaDriver.code("screen_locked: window_id 4 is on a locked screen") == "screen_locked")
        #expect(CuaDriver.code("px_capture_unavailable") == "px_capture_unavailable" && CuaDriver.code(nil) == nil && CuaDriver.code("") == nil)
    }

    /// The app's own windows and those that cannot be told are never shown.
    @Test func hiddenWindows() {
        func window(_ pid: Int32) -> CuaDriver.Window { CuaDriver.Window(id: 1, pid: pid, app: "", title: "", isOnScreen: true, order: 1, hasSize: true, isSystemMark: false) }
        #expect(DeviceScreen.isHidden(window(getpid())))
        #expect(DeviceScreen.isHidden(window(99_999_999)), "no such program")
        let owner = DeviceScreen.Program(getpid())!
        #expect(owner.is((bundle: "x", name: (owner.path as NSString).lastPathComponent)))
        #expect(DeviceScreen.askingPrograms.contains { $0.bundle == "com.apple.LocalAuthentication.UIAgent" && $0.name == "coreautha" })
    }

    /// Every screen line stands on its own in the log.
    @Test func screenLinesStand() {
        var repeats = DeedRepeats()
        let start = Date.now
        var lines: [DeviceDeed] = []
        for n in 0..<3 {
            var deed = DeviceDeed(id: UUID(), agent: "ada", session: "main", kind: "look", what: "window w41", started: start.addingTimeInterval(Double(n)))
            #expect(!repeats.isRepeat(deed, now: deed.started))
            deed.outcome = "looked at Forms"
            deed.ended = deed.started
            lines += repeats.add(deed)
        }
        #expect(lines.count == 3)
    }

    @Test func shownTextAfterItsElement() {
        let out = CuaDriver.inOrder([element(0), element(1, parent: 0), element(2, parent: 0)], [element(-1, parent: 1, top: 30, shown: true), element(-1, parent: 1, top: 10, shown: true), element(-1, parent: 9, shown: true)])
        #expect(out.map { "\($0.isShown ? "t" : "e")\($0.isShown ? Int($0.top) : $0.index)" } == ["e0", "e1", "t10", "t30", "e2", "t0"])
    }

    /// Against a stand-in for cua-driver that speaks MCP the same way.
    @Test(.timeLimit(.minutes(1))) func speaksMCP() async throws {
        let root = try folder()
        let script = "\(root)/cua-driver"
        try Self.fakeCua.write(toFile: script, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script)
        let cua = CuaDriver(program: script, hostBundle: "ai.somora.test")
        let windows = try await cua.windows()
        #expect(windows.map(\.id) == [7, 8] && windows[0].app == "Forms" && windows[0].order == 0 && windows[0].hasSize && !windows[1].hasSize)
        let look = try await cua.look(windows[0], find: "Title", picture: true, maxEdge: 640, session: "s1")
        #expect(look.elements.map(\.label) == ["New Entry", "Title", "Shown text"] && look.elements[1].value == "Lunch" && look.picture == Data("jpeg".utf8))
        #expect(look.width == 640 && look.total == 2 && !look.isTruncated)
        // What Cua was asked, as it was asked, and with telemetry off.
        let asked = try String(contentsOfFile: "\(root)/asked", encoding: .utf8)
        #expect(asked.contains(#""query":"Title""#) && asked.contains(#""max_image_dimension":640"#) && asked.contains("env:false,false,false"))
        #expect(await cua.isRunning)
        await cua.stop()
        #expect(await until(3) { await !cua.isRunning })
        // Needed again: it starts again.
        #expect(try await cua.windows().count == 2)
        #expect(await cua.isRunning)
        await cua.stop()
    }

    /// A Cua that does not answer its first greeting is ended; the next
    /// request starts another one.
    @Test(.timeLimit(.minutes(1))) func stuckAtTheStart() async throws {
        let root = try folder()
        let script = "\(root)/cua-driver"
        try Self.fakeCua.replacing("for line in sys.stdin:", with: "if not os.path.exists(os.path.join(os.path.dirname(sys.argv[0]), 'once')):\n    open(os.path.join(os.path.dirname(sys.argv[0]), 'once'), 'w').close()\n    import time; time.sleep(30)\nfor line in sys.stdin:").write(toFile: script, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script)
        let cua = CuaDriver(program: script, hostBundle: "ai.somora.test", answerLimit: .seconds(1))
        let start = Date.now
        await #expect(throws: CuaDriver.Failure(text: "Cua did not answer in time.")) { try await cua.windows() }
        #expect(Date.now.timeIntervalSince(start) < 5)
        #expect(try await cua.windows().count == 2)
        await cua.stop()
    }

    private static let fakeCua = #"""
    #!/usr/bin/python3 -I
    import json, os, sys
    out = open(os.path.join(os.path.dirname(sys.argv[0]), "asked"), "a")
    out.write("env:%s,%s,%s\n" % (os.environ.get("CUA_DRIVER_RS_TELEMETRY_ENABLED"), os.environ.get("CUA_TELEMETRY_ENABLED"), os.environ.get("CUA_DRIVER_RS_UPDATE_CHECK")))
    for line in sys.stdin:
        m = json.loads(line)
        out.write(line); out.flush()
        if "id" not in m: continue
        p = m.get("params", {})
        r = {}
        if m["method"] == "initialize": r = {"protocolVersion": "2025-06-18", "capabilities": {}}
        elif p.get("name") == "list_windows":
            r = {"content": [{"type": "text", "text": "2 windows"}], "structuredContent": {"windows": [
                {"window_id": 7, "pid": 1, "app_name": "Forms", "title": "New Entry", "is_on_screen": True, "z_index": 0, "bounds": {"x": 0, "y": 0, "width": 400, "height": 300}},
                {"window_id": 8, "pid": 1, "app_name": "Forms", "title": "", "is_on_screen": False, "z_index": None, "bounds": {"x": 0, "y": 0, "width": 0, "height": 0}}]}}
        elif p.get("name") == "get_window_state":
            a = p["arguments"]
            r = {"content": [{"type": "image", "mimeType": "image/jpeg", "data": "anBlZw=="}, {"type": "text", "text": "window"}],
                 "structuredContent": {"window_title": "New Entry", "total_element_count": 2, "truncated": False, "screenshot_width": a["max_image_dimension"], "screenshot_height": 480,
                   "elements": [{"element_index": 0, "role": "AXWindow", "title": "New Entry", "depth": 0}, {"element_index": 1, "role": "AXTextField", "label": "Title", "value": "Lunch", "depth": 1, "parent_index": 0}],
                   "observations": [{"role": "AXStaticText", "label": "Shown text", "parent_index": 1, "depth": 2}]}}
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)
    """#
}

@Suite(.timeLimit(.minutes(1))) struct DeviceHosting {
    private func host(_ allows: Allows, _ sink: Sink, isPaused: Bool = false) -> DeviceHost {
        DeviceHost(allows: allows, isPaused: isPaused, searcher: "/usr/bin/true", background: jobs, send: { await sink.take($0) }, onDeed: { deed in Task { await sink.note(deed) } })
    }
    private let jobs = temporaryJobs()
    private func ask(_ host: DeviceHost, _ id: UInt32, _ rest: String) async throws {
        await host.receive(try JSONDecoder().decode(ServerMessage.self, from: Data(#"{"t":"open","id":\#(id),"agent":"ada","session":"main",\#(rest)}"#.utf8)))
    }

    @Test func levels() async throws {
        let root = try folder(), mark = "\(root)/ran"
        try "text".write(toFile: "\(root)/a", atomically: true, encoding: .utf8)
        let ops = [#""op":"info""#, #""op":"read","path":"\#(root)/a""#, #""op":"mkdir","path":"\#(root)/new""#, #""op":"run","command":"touch \#(mark)""#, #""op":"job-start","job":"j","command":"touch \#(mark)""#]
        let expected: [(Allows, Bool, [String])] = [
            (.nothing, false, ["done", "nothing-allowed", "nothing-allowed", "nothing-allowed", "nothing-allowed"]),
            (.filesAndCommands, true, ["done", "paused", "paused", "paused", "paused"]),
            (.files, false, ["done", "done", "done", "files-only", "files-only"]),
            (.filesAndCommands, false, ["done", "done", "done", "done", "done"]),
        ]
        for (allows, isPaused, codes) in expected {
            let sink = Sink(), host = host(allows, sink, isPaused: isPaused)
            #expect(!FileManager.default.fileExists(atPath: mark))
            for (n, op) in ops.enumerated() { try await ask(host, UInt32(n + 1), op) }
            #expect(await until { await sink.answers.count == 5 })
            for n in 1...5 { #expect(await sink.code(UInt32(n)) == codes[n - 1], "\(allows) \(isPaused) \(n)") }
            #expect(await until { await sink.deeds.filter { $0.outcome != nil }.count == 4 })
        }
        #expect(FileManager.default.fileExists(atPath: mark))
    }

    /// The screen: only on top of commands, and only when it is allowed
    /// itself; files alone allow a fixed list.
    @Test func screenLevels() async throws {
        let ops = [#""op":"screen","action":"windows""#, #""op":"screen","action":"look","window":41,"picture":true,"maxEdge":800"#, #""op":"something-new""#]
        let expected: [(Allows, Bool, Bool, [String])] = [
            (.files, true, false, ["files-only", "files-only", "files-only"]),
            (.filesAndCommands, false, false, ["no-screen", "no-screen", "unknown-operation"]),
            (.filesAndCommands, true, true, ["paused", "paused", "paused"]),
            (.filesAndCommands, true, false, ["done", "done", "unknown-operation"]),
        ]
        for (allows, screen, isPaused, codes) in expected {
            let sink = Sink(), display = FakeScreen()
            let host = DeviceHost(allows: allows, isPaused: isPaused, screen: screen, display: display, searcher: "/usr/bin/true", background: jobs, send: { await sink.take($0) }, onDeed: { deed in Task { await sink.note(deed) } })
            for (n, op) in ops.enumerated() { try await ask(host, UInt32(n + 1), op) }
            #expect(await until { await sink.answers.count == 3 })
            for n in 1...3 { #expect(await sink.code(UInt32(n)) == codes[n - 1], "\(allows) \(screen) \(isPaused) \(n)") }
            if codes[0] == "done" {
                // The picture in pieces on the output channel, the size asked for passed on.
                #expect(await sink.parts[DeviceProtocol.Channel.output]?.count == 150_000)
                #expect(await Set(display.asked) == ["windows", "look 41 800 ada\nmain"])
                #expect(await until { await Set(sink.deeds.compactMap(\.outcome)).isSuperset(of: ["1 window", "looked at Forms, with a picture"]) })
                #expect(await sink.deeds.map(\.what).contains("window w41"))
            } else {
                #expect(await display.asked.isEmpty)
            }
        }
    }

    /// Paused and allowed again at once: the look after it waits for the
    /// stop from before and is not ended by it.
    @Test func pauseThenAllowAgain() async throws {
        let sink = Sink(), display = FakeScreen(slowStop: true)
        let host = DeviceHost(allows: .filesAndCommands, isPaused: false, screen: true, display: display, searcher: "/usr/bin/true", background: jobs, send: { await sink.take($0) }, onDeed: { deed in Task { await sink.note(deed) } })
        await host.set(allows: .filesAndCommands, isPaused: true, screen: true)
        await host.set(allows: .filesAndCommands, isPaused: false, screen: true)
        try await ask(host, 1, #""op":"screen","action":"look","window":41"#)
        #expect(await until { await sink.code(1) == "done" })
        #expect(await display.asked == ["stop", "look 41 0 ada\nmain"])
    }

    /// A stopped look whose number comes again sends nothing under it.
    @Test func numberUsedAgain() async throws {
        let root = try folder()
        try "abc".write(toFile: "\(root)/a", atomically: true, encoding: .utf8)
        let sink = Sink(), display = FakeScreen(slow: true)
        let host = DeviceHost(allows: .filesAndCommands, isPaused: false, screen: true, display: display, searcher: "/usr/bin/true", background: jobs, send: { await sink.take($0) }, onDeed: { deed in Task { await sink.note(deed) } })
        try await ask(host, 15, #""op":"screen","action":"look","window":41"#)
        try await Task.sleep(for: .milliseconds(100))
        await host.receive(.cancel(15))
        // The new one under the same number stays open while the old look ends.
        try await ask(host, 15, #""op":"write","mode":"create","path":"\#(root)/b""#)
        try await Task.sleep(for: .milliseconds(700))
        #expect(await sink.parts.isEmpty, "no picture under the new number")
        #expect(await sink.answers.isEmpty, "no answer for the old look, none yet for the write")
        await host.receive(.end(15))
        #expect(await until { await sink.code(15) == "done" })
        #expect(await sink.answers.count == 1 && FileManager.default.fileExists(atPath: "\(root)/b"))
    }

    /// Taking the screen away stops Cua and what is looked at right now.
    @Test func screenTakenAway() async throws {
        let sink = Sink(), display = FakeScreen(slow: true)
        let host = DeviceHost(allows: .filesAndCommands, isPaused: false, screen: true, display: display, searcher: "/usr/bin/true", background: jobs, send: { await sink.take($0) }, onDeed: { deed in Task { await sink.note(deed) } })
        try await ask(host, 1, #""op":"screen","action":"look","window":41"#)
        try await Task.sleep(for: .milliseconds(100))
        await host.set(allows: .filesAndCommands, isPaused: false, screen: false)
        #expect(await until(1) { await sink.answers == [1: "stopped"] })
        #expect(await until(1) { await display.stopped })
        try await Task.sleep(for: .milliseconds(600))
        #expect(await sink.parts.isEmpty, "nothing comes after the stop")
    }

    @Test func pauseInTheMiddle() async throws {
        let mark = "\(try folder())/late"
        let sink = Sink(), host = host(.filesAndCommands, sink)
        try await ask(host, 1, #""op":"run","command":"sleep 1; touch \#(mark)""#)
        // A file whose content is still on its way.
        try await ask(host, 2, #""op":"write","mode":"create","path":"\#(mark)""#)
        try await Task.sleep(for: .milliseconds(300))
        await host.set(allows: .filesAndCommands, isPaused: true)
        #expect(await until(1) { await sink.answers == [1: "stopped", 2: "stopped"] })
        await host.receive(.end(2))
        try await Task.sleep(for: .seconds(1.3))
        #expect(!FileManager.default.fileExists(atPath: mark))
        #expect(await sink.answers.count == 2)
    }

    /// Every command stops at once, also when the line takes nothing.
    @Test func pauseOnABlockedLine() async throws {
        let root = try folder()
        let sink = Sink()
        let host = DeviceHost(allows: .filesAndCommands, isPaused: false, searcher: "/usr/bin/true", background: jobs, send: { _ in try? await Task.sleep(for: .seconds(20)) }, onDeed: { deed in Task { await sink.note(deed) } })
        for n in 1...5 { try await ask(host, UInt32(n), #""op":"run","command":"sleep 1; touch \#(root)/\#(n)""#) }
        try await Task.sleep(for: .milliseconds(300))
        let start = Date.now
        await host.set(allows: .filesAndCommands, isPaused: true)
        #expect(Date.now.timeIntervalSince(start) < 0.5)
        try await Task.sleep(for: .seconds(1.3))
        #expect(try DeviceFiles.list(root).isEmpty)
        #expect(await sink.deeds.filter { $0.outcome == "stopped by you" }.count == 5)
    }

    /// A background command goes on when the line ends or access is paused.
    @Test func backgroundGoesOn() async throws {
        let root = try folder()
        let sink = Sink(), first = host(.filesAndCommands, sink)
        try await ask(first, 1, #""op":"job-start","job":"j","cwd":"\#(root)","command":"sleep 0.8; echo out; touch late""#)
        #expect(await until { await sink.code(1) == "done" })
        await first.set(allows: .filesAndCommands, isPaused: true)
        try await ask(first, 2, #""op":"job-log","job":"j","maxOutput":100"#)
        #expect(await until { await sink.code(2) == "paused" })
        await first.close()
        let second = host(.filesAndCommands, sink)
        #expect(await until { FileManager.default.fileExists(atPath: "\(root)/late") })
        try await ask(second, 3, #""op":"job-log","job":"j","maxOutput":100"#)
        #expect(await until { await sink.code(3) == "done" })
        #expect(await sink.text(1) == "out\n")
        try await ask(second, 4, #""op":"job-kill","job":"j","signal":"TERM""#)
        try await ask(second, 5, #""op":"job-status","job":"none""#)
        #expect(await until { await sink.answers.count == 5 })
        let codes = await sink.answers
        #expect(codes[4] == "done" && codes[5] == "no-job")
        // Named by what it runs, and asking how it does is no line.
        #expect(await until { await sink.deeds.filter { $0.outcome != nil }.count == 4 })
        #expect(await sink.deeds.allSatisfy { $0.what.hasPrefix("sleep 0.8") })
    }

    @Test func typedAtOnce() async throws {
        let sink = Sink(), host = host(.filesAndCommands, sink)
        try await ask(host, 1, #""op":"run","command":"read a; echo got $a","terminal":{"cols":80,"rows":24}"#)
        await host.receive(DeviceProtocol.frame(1, 0, Data("early\r".utf8)))
        #expect(await until { await sink.text(1).contains("got early") })
    }

    @Test func writeAndReadBack() async throws {
        let file = "\(try folder())/big", content = Data((0..<300_000).map { UInt8($0 % 251) })
        let sink = Sink(), host = host(.files, sink)
        try await ask(host, 5, #""op":"write","mode":"replace","path":"\#(file)""#)
        for at in stride(from: 0, to: content.count, by: 65_536) { await host.receive(DeviceProtocol.frame(5, 0, content[at..<min(at + 65_536, content.count)])) }
        #expect(!FileManager.default.fileExists(atPath: file))
        await host.receive(.end(5))
        #expect(await until { await sink.code(5) == "done" })
        try await ask(host, 6, #""op":"read","path":"\#(file)""#)
        #expect(await until { await sink.code(6) == "done" })
        #expect(await sink.parts[1] == content)
        #expect(await until { await sink.deeds.last?.outcome == "300000 bytes" })
    }

    @Test func closedLine() async throws {
        let mark = "\(try folder())/late"
        let sink = Sink(), host = host(.filesAndCommands, sink)
        try await ask(host, 1, #""op":"run","command":"sleep 1; touch \#(mark)""#)
        try await Task.sleep(for: .milliseconds(200))
        await host.close()
        try await Task.sleep(for: .seconds(1.3))
        #expect(!FileManager.default.fileExists(atPath: mark))
        #expect(await sink.answers.isEmpty)
        #expect(await until { await sink.deeds.last?.outcome == "connection lost" })
    }

    @Test func searchTakesNoForeignOptions() throws {
        func request(_ rest: String) throws -> DeviceRequest { try JSONDecoder().decode(DeviceRequest.self, from: Data(#"{"id":1,"op":"search","agent":"a",\#(rest)}"#.utf8)) }
        let nasty = DeviceFiles.searchArguments(try request(#""pattern":"--pre=sh","include":"--pre=sh","limit":7,"context":99"#), in: "/x")
        #expect(nasty == ["--no-config", "--no-messages", "--no-require-git", "--json", "--max-count=7", "--context=5", "--glob=--pre=sh", "--regexp=--pre=sh", "--iglob=!**/ai.somora.mac*", "--", "/x"])
        #expect(DeviceFiles.searchArguments(try request(#""path":"/y""#), in: "/y").contains("--files"))
    }
}

@Suite(.timeLimit(.minutes(1))) struct DeviceBackground {
    private let jobs = temporaryJobs()
    private func start(_ id: String, _ command: String, folder: String? = nil) throws -> DeviceJobs.Started { try jobs.start(id, command, folder: folder, agent: "ada", session: "main") }
    private func text(_ id: String, most: Int = 1000) async throws -> (String, String, Bool) {
        let sink = Sink()
        let tail = try await jobs.tail(id, most: most) { await sink.add($0, $1) }
        return (await sink.text(1), await sink.text(2), tail.truncated)
    }

    @Test func fromStartToEnd() async throws {
        let root = try folder()
        let made = try start("job_1", "pwd; echo \"it's\" >&2; until test -e go; do sleep 0.05; done; exit 7", folder: root)
        #expect(made.pid > 0 && made.outFile.hasSuffix("/job_1.out"))
        #expect(try jobs.state("job_1") == .init(alive: true, exit_code: nil))
        #expect(await until { (try? await text("job_1"))?.1 == "it's\n" })
        #expect(try await text("job_1").0 == "\(root)\n")
        #expect(jobs.running().map(\.command) == [try jobs.command(of: "job_1")] && jobs.running().first?.agent == "ada")
        try "".write(toFile: "\(root)/go", atomically: true, encoding: .utf8)
        #expect(await until { (try? jobs.state("job_1")) == .init(alive: false, exit_code: 7) })
        #expect(await until { jobs.running().isEmpty })
        // Put aside, and still known.
        #expect(try jobs.state("job_1").exit_code == 7)
        try FileManager.default.setAttributes([.modificationDate: Date.now.addingTimeInterval(-90)], ofItemAtPath: jobs.records.appending(path: "job_1.exit").path(percentEncoded: false))
        let report = try jobs.report("job_1")
        #expect(report.exit_code == 7 && (90_000..<120_000).contains(report.endedAgoMs ?? 0))
        #expect(try await text("job_1").2 == false)
        #expect(try jobs.signal("job_1", "TERM") == false)
        let rights = try FileManager.default.attributesOfItem(atPath: made.outFile)[.posixPermissions] as? Int
        #expect(rights == 0o600)
    }

    @Test func stoppingReachesEverything() async throws {
        let mark = "\(try folder())/late"
        _ = try start("a", "(sleep 1; touch \(mark)) & sleep 30")
        try await Task.sleep(for: .milliseconds(400))
        #expect(try jobs.signal("a", "TERM"))
        #expect(await until(2) { (try? jobs.state("a")) == .init(alive: false, exit_code: 143) })
        // One that cleans up first is waited for, and ends as it says.
        _ = try start("b", "/bin/sh -c 'trap \"sleep 0.5; echo clean; exit 3\" TERM; while :; do sleep 0.1; done'")
        try await Task.sleep(for: .milliseconds(400))
        #expect(try jobs.signal("b", "TERM") && jobs.state("b").alive)
        #expect(await until(3) { (try? jobs.state("b")) == .init(alive: false, exit_code: 3) })
        #expect(try await text("b").0 == "clean\n")
        // By the person: its agent can read it.
        _ = try start("d", "echo one >&2; sleep 30")
        #expect(await until { (try? await text("d"))?.1 == "one\n" })
        try await jobs.stopForPerson("d")
        #expect(await until(2) { (try? jobs.state("d").alive) == false })
        #expect(try await text("d").1.contains("The person at this Mac stopped this command."))
        // Something it started is deaf to that and outlives it: still shown,
        // and gone in the end.
        let ready = "\(try folder())/ready"
        _ = try start("e", "/bin/sh -c 'trap \"\" TERM; touch \(ready); while :; do sleep 0.1; done' & sleep 30")
        #expect(await until { FileManager.default.fileExists(atPath: ready) })
        #expect(try jobs.signal("e", "TERM"))
        #expect(await until(2) { (try? jobs.state("e").alive) == false })
        #expect(jobs.running().map(\.id) == ["e"])
        try await jobs.stopForPerson("e", patience: 0.5)
        #expect(await until(2) { jobs.running().isEmpty })
        // Killed outright, it leaves no word.
        _ = try start("c", "sleep 30")
        #expect(try jobs.signal("c", "KILL"))
        #expect(await until(2) { (try? jobs.state("c")) == .init(alive: false, exit_code: nil) })
        try await Task.sleep(for: .seconds(1))
        #expect(!FileManager.default.fileExists(atPath: mark))
    }

    @Test func outputs() async throws {
        _ = try start("big", "head -c 300000 /dev/zero | tr '\\0' x; echo end")
        #expect(await until { (try? jobs.state("big").exit_code) == 0 })
        let (out, errors, isCut) = try await text("big", most: 100_000)
        #expect(out.count == 100_000 && out.hasSuffix("xend\n") && errors.isEmpty && isCut)
    }

    @Test func problems() throws {
        func code(_ work: () throws -> Void) -> String? { do { try work(); return nil } catch { return (error as? DeviceFailure)?.code } }
        #expect(code { _ = try jobs.state("none") } == "no-job")
        #expect(code { _ = try jobs.state("../x") } == "no-job")
        #expect(code { _ = try start("../x", "true") } == "bad-request")
        #expect(code { _ = try start("x", "true", folder: "/none") } == "ENOENT")
        _ = try start("once", "true")
        #expect(code { _ = try start("once", "true") } == "bad-request")
        // Also when its output was removed.
        for end in ["out", "err"] { try FileManager.default.removeItem(at: jobs.output.appending(path: "once.\(end)")) }
        #expect(code { _ = try start("once", "true") } == "bad-request")
        // Not allowed any more at the last moment: nothing has begun.
        let mark = jobs.records.appending(path: "mark").path
        #expect(code { _ = try jobs.start("late", "touch \(mark)", folder: nil, agent: "ada", session: nil) { throw DeviceFailure("stopped") } } == "stopped")
        #expect(code { _ = try jobs.state("late") } == "no-job")
        #expect(!FileManager.default.fileExists(atPath: mark))
        #expect(code { _ = try jobs.signal("once", "STOP") } == "bad-request")
    }

    /// A number that has gone to another process is not the job.
    @Test func anotherProcess() throws {
        _ = try start("old", "sleep 5")
        let file = jobs.records.appending(path: "old.json")
        var record = try JSONDecoder().decode(DeviceJobs.Record.self, from: Data(contentsOf: file))
        let pid = record.pid
        record.born -= 1
        try JSONEncoder().encode(record).write(to: file)
        #expect(try jobs.state("old") == .init(alive: false, exit_code: nil) && jobs.signal("old", "KILL") == false)
        #expect(kill(pid, 0) == 0)
        killpg(pid, SIGKILL)
    }

    @Test func sessions() {
        #expect(DeviceTmux.parse("mine\t\nfix\tada\nx y\tbob\n") == [.init(name: "fix", agent: "ada"), .init(name: "x y", agent: "bob")])
        #expect(DeviceTmux.parse("").isEmpty)
    }
}

@Suite struct DeviceMemory {
    @Test func repeats() {
        var repeats = DeedRepeats()
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        func deed(_ what: String, at seconds: Double, took: Double = 0.1, _ outcome: String = "code 0") -> DeviceDeed {
            DeviceDeed(id: UUID(), agent: "ada", session: nil, kind: "run", what: what, started: start + seconds, outcome: outcome, ended: start + seconds + took)
        }
        func outcomes(_ deeds: [DeviceDeed]) -> [String] { deeds.map { "\($0.what): \($0.outcome ?? "")" } }
        #expect(outcomes(repeats.add(deed("look", at: 0))) == ["look: code 0"])
        #expect(repeats.isRepeat(deed("look", at: 5), now: start + 5) && !repeats.isRepeat(deed("other", at: 5), now: start + 5))
        for n in 1...20 { #expect(repeats.add(deed("look", at: Double(n) * 5)).isEmpty) }
        // What takes its time is always worth a line, and so is another end.
        #expect(outcomes(repeats.add(deed("build", at: 101, took: 60))) == ["build: code 0"])
        #expect(outcomes(repeats.add(deed("build", at: 200, took: 60))) == ["build: code 0"])
        let until = DeviceLog.stamp(start + 100, "HH:mm")
        #expect(outcomes(repeats.add(deed("look", at: 105, "code 1"))) == ["look: code 0, 20 more times until \(until)", "look: code 1"])
        #expect(repeats.add(deed("look", at: 110, "code 1")).isEmpty)
        // Over for a while: said with the next thing that happens.
        #expect(outcomes(repeats.add(deed("other", at: 800))) == ["look: code 1, 1 more time until \(DeviceLog.stamp(start + 110, "HH:mm"))", "other: code 0"])
        // A long watch is heard of once an hour.
        let lines = (0..<1500).flatMap { repeats.add(deed("watch", at: 1000 + Double($0) * 5)) }
        #expect(lines.count == 3)
        #expect(repeats.settle().count == 1 && repeats.settle().isEmpty)
    }

    @Test func log() throws {
        let log = DeviceLog(folder: URL(filePath: try folder()).appending(path: "Activity"))
        var deed = DeviceDeed(id: UUID(), agent: "ada", session: "main", kind: "run", what: "echo a\n\techo b", started: .now, outcome: "code 0")
        try log.add(deed)
        deed.outcome = "code 1"
        try log.add(deed)
        let lines = log.latest()
        #expect(lines.map(\.outcome) == ["code 1", "code 0"])
        #expect(lines.first?.who == "ada/main" && lines.first?.what == "echo a\\n\\techo b")
        let rights = try FileManager.default.attributesOfItem(atPath: log.file().path(percentEncoded: false))[.posixPermissions] as? Int
        #expect(rights == 0o600)
    }

    @Test func pairings() throws {
        let file = PairingFile(url: URL(filePath: try folder()).appending(path: "device.json"))
        let one = URL(string: "https://one.example")!, two = URL(string: "https://two.example")!
        #expect(file.pairing(with: one) == nil)
        try file.set(Pairing(id: "c_1", secret: "s", name: "mac", allows: .files), with: one)
        try file.set(Pairing(id: "c_2", secret: "t", name: "mac", allows: .nothing), with: two)
        try file.set(nil, with: two)
        #expect(file.pairing(with: one)?.allows == .files && file.pairing(with: two) == nil)
        // A file of an app from before the screen.
        let old = URL(filePath: try folder()).appending(path: "device.json")
        try Data(#"{"https://one.example":{"id":"c_1","secret":"s","name":"mac","allows":"files and commands","isPaused":false}}"#.utf8).write(to: old)
        let read = PairingFile(url: old).pairing(with: one)
        #expect(read?.allows == .filesAndCommands && read?.screen == false && read?.allowsScreen == false)
        var screen = try #require(read)
        screen.screen = true
        #expect(screen.allowsScreen)
        screen.allows = .files
        #expect(!screen.allowsScreen, "only on top of commands")
    }
}
