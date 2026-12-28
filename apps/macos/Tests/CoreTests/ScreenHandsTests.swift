import Foundation
import Testing
@testable import SomoraCore

/// The hands of agents on the screen, against a stand-in for cua-driver
/// that answers as 0.87.0 does: snapshots, stale addresses, outcomes.
@Suite(.timeLimit(.minutes(1))) struct ScreenHands {
    /// The person, as the tests need them.
    final class Person: @unchecked Sendable {
        private let lock = NSLock()
        private var idleFor = 100.0
        private var lettings = 0
        private var stealing: Int32?
        private var sticking = false
        private var focusCalls = 0
        private var clickedAgo = 100.0
        private var frontPid: Int32 = 4242
        /// The program in front.
        var front: Int32 {
            get { lock.withLock { frontPid } }
            set { lock.withLock { frontPid = newValue } }
        }
        /// The program that takes the focus after a hand: at the second look
        /// at it, given back by the next; or for good, when it sticks.
        var steal: Int32? {
            get { lock.withLock { stealing } }
            set { lock.withLock { stealing = newValue; focusCalls = 0 } }
        }
        var sticks: Bool {
            get { lock.withLock { sticking } }
            set { lock.withLock { sticking = newValue } }
        }
        var clicked: Double {
            get { lock.withLock { clickedAgo } }
            set { lock.withLock { clickedAgo = newValue } }
        }
        func focus() -> PersonFocus {
            lock.withLock {
                focusCalls += 1
                if let stealing, focusCalls == 2 || sticking && focusCalls > 1 { return PersonFocus(pid: stealing, window: 7) }
                return PersonFocus(pid: 4242, window: 99)
            }
        }
        var idle: Double {
            get { lock.withLock { idleFor } }
            set { lock.withLock { idleFor = newValue } }
        }
        var letGo: Int { lock.withLock { lettings } }
        func didLetGo() { lock.withLock { lettings += 1 } }
        var input: PersonInput {
            PersonInput(
                idle: { self.idle }, front: { self.front }, topWindow: { _, _ in 7 }, letGo: { self.didLetGo() },
                focus: { self.focus() }, clicked: { self.clicked },
                rights: { ScreenRights(accessibility: true, screenRecording: true) }, isLocked: { false },
                tick: .milliseconds(20), patience: .milliseconds(300))
        }
    }

    private func screen() throws -> (DeviceScreen, Person, String) {
        let root = URL.temporaryDirectory.appending(path: "somora-hands-\(UUID().uuidString)").path(percentEncoded: false)
        try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
        let script = "\(root)/cua-driver"
        try Self.fakeCua.write(toFile: script, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script)
        let person = Person()
        return (DeviceScreen(cua: CuaDriver(program: script, hostBundle: "ai.somora.test"), person: person.input), person, root)
    }

    private let ada = ScreenWho(agent: "ada", session: "main", turn: "t1")
    private let bob = ScreenWho(agent: "bob", session: "other", turn: "t9")

    private func act(_ verb: String, _ element: String? = nil, text: String? = nil, value: String? = nil, keys: String? = nil, x: Double? = nil, y: Double? = nil, front: Bool = false) -> ScreenAct {
        ScreenAct(verb: verb, window: 7, element: element, x: x, y: y, text: text, value: value, keys: keys, front: front, maxEdge: 400)
    }

    private func asked(_ root: String) -> String { (try? String(contentsOfFile: "\(root)/asked", encoding: .utf8)) ?? "" }

    /// A hand needs a turn, and while one session's turn uses the screen,
    /// another's is refused; once given up, it may.
    @Test func oneAtATime() async throws {
        let (screen, _, root) = try screen()
        let (look, _) = try await screen.look(7, find: nil, picture: true, maxEdge: 400, who: ada.key)
        var noTurn = ada
        noTurn.turn = nil
        await #expect(throws: DeviceFailure("no-turn")) { try await screen.act(act("click", "\(look.look).1"), who: noTurn) }
        let (clicked, _) = try await screen.act(act("click", "\(look.look).1"), who: ada)
        #expect(clicked.outcome == "done", "the window shows it: \(clicked)")
        await #expect(throws: DeviceFailure("busy", "ada")) { try await screen.act(act("press", keys: "return"), who: bob) }
        // Looking is still for everyone.
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: bob.key)
        // An earlier turn of the same session does not give it up for a later one.
        var earlier = ada
        earlier.turn = "t0"
        #expect(await !screen.release(who: earlier, ended: true))
        // Nor one without a turn.
        #expect(await !screen.release(who: noTurn, ended: false))
        #expect(await !screen.release(who: bob, ended: false), "bob has nothing to let go of")
        await #expect(throws: DeviceFailure("busy", "ada")) { try await screen.act(act("press", keys: "return"), who: bob) }
        #expect(await screen.release(who: ada, ended: true))
        // A hand of that turn still on its way takes nothing.
        await #expect(throws: DeviceFailure("stopped")) { try await screen.act(act("press", keys: "return"), who: ada) }
        let (pressed, _) = try await screen.act(act("press", keys: "cmd+s"), who: bob)
        #expect(pressed.outcome == "sent" && pressed.app == "Forms")
        // A chord through press_key: Cua 0.86 has no `hotkey` any more.
        #expect(asked(root).contains(#""modifiers":["cmd"]"#) && asked(root).contains(#""key":"s""#))
        #expect(!asked(root).contains(#""name":"hotkey""#))
        await screen.stop()
    }

    /// After a hand somora looks again; the agent's addresses still count
    /// for what is still there, and the answer says what changed.
    @Test func addressesAfterAHand() async throws {
        let (screen, _, root) = try screen()
        let (look, _) = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        #expect(look.look == 1 && look.elements.contains { $0.label == "Save" && $0.i == 1 })
        let (clicked, picture) = try await screen.act(act("click", "1.1"), who: ada)
        #expect(clicked.outcome == "done" && clicked.look == 2 && picture == nil)
        #expect(clicked.changed?.map(\.label) == ["Saved"], "only what is new")
        // [1.2] is the title field, still there: it counts.
        let (typed, _) = try await screen.act(act("type", "1.2", text: "Lunch with Bea"), who: ada)
        #expect(typed.outcome == "done" && typed.arrived == 14 && typed.of == 14)
        #expect(typed.changed?.first { $0.label == "Title" }?.value == "Lunch with Bea")
        #expect(asked(root).contains(#""element_token":"s00000002:2""#), "found again in somora's look")
        // A look of the agent's own: from then on only its addresses count.
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        await #expect(throws: DeviceFailure("stale", "[1.2]")) { try await screen.act(act("type", "1.2", text: "x"), who: ada) }
        await #expect(throws: DeviceFailure("bad-request", "1-2 is no address; they look like 7.12.")) { try await screen.act(act("type", "1-2", text: "x"), who: ada) }
        await screen.stop()
    }

    /// Another session's hand since a look makes it old.
    @Test func othersHandsMakeLooksOld() async throws {
        let (screen, _, _) = try screen()
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: bob.key)
        _ = try await screen.act(act("click", "1.1"), who: bob)
        #expect(await screen.release(who: bob, ended: false))
        await #expect(throws: DeviceFailure("stale", "[1.2]")) { try await screen.act(act("type", "1.2", text: "x"), who: ada) }
        await screen.stop()
    }

    /// Nothing sent: no look after it, and the addresses stay.
    @Test func refusedLeavesAddresses() async throws {
        let (screen, _, _) = try screen()
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let (refused, _) = try await screen.act(act("click", "1.4"), who: ada)
        #expect(refused.outcome == "refused" && refused.why == "needs-front" && refused.look == nil)
        let (again, _) = try await screen.act(act("click", "1.1"), who: ada)
        #expect(again.outcome == "done")
        await screen.stop()
    }

    /// Long text goes in pieces; all of it counted.
    @Test func longText() async throws {
        let (screen, _, root) = try screen()
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let text = String(repeating: "äbc🐨 ", count: 50)
        let (typed, _) = try await screen.act(act("type", "1.2", text: text), who: ada)
        #expect(typed.outcome == "done" && typed.arrived == text.count && typed.of == 250)
        #expect(asked(root).components(separatedBy: #""name":"type_text""#).count - 1 == 3)
        await screen.stop()
    }

    /// Where Cua cannot say how many keys went, no count is made up.
    @Test func unknownCount() async throws {
        let (screen, _, _) = try screen()
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let short = try await screen.act(act("type", "1.6", text: "twelve chars"), who: ada).0
        // The field shows it afterwards: done; Cua counted the keys.
        #expect(short.outcome == "done" && short.arrived == 12 && short.of == 12)
        let l = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key).0.look
        let text = String(repeating: "xyz ", count: 150)
        let (typed, _) = try await screen.act(act("type", "\(l).6", text: text), who: ada)
        // Only the first piece had an element: how many went is not known.
        #expect(typed.outcome == "done" && typed.arrived == nil && typed.of == 600)
        await screen.stop()
    }

    /// A web page's dropdown: one batch in front, with the look's session;
    /// refused as a whole is refused; a disabled one is not clicked.
    @Test func webSelect() async throws {
        let (screen, _, root) = try screen()
        var l = try await screen.look(7, find: nil, picture: true, maxEdge: 400, who: ada.key).0.look
        let (chosen, _) = try await screen.act(act("select", "\(l).7", value: "Größe"), who: ada)
        #expect(chosen.outcome == "done" && chosen.shows == "Größe" && chosen.front)
        #expect(asked(root).contains(#""key":"ö""#) && asked(root).contains(#""x":275"#), "key by key, at the middle in picture pixels")
        await #expect(throws: DeviceFailure("bad-request", "select in a web page takes an entry's name of at most 60 characters.")) {
            try await screen.act(act("select", "\(chosen.look ?? 0).7", value: String(repeating: "x", count: 61)), who: ada)
        }
        // Refused as a whole, before any step: refused, not sent.
        FileManager.default.createFile(atPath: "\(root)/batch-refused", contents: nil)
        l = try await screen.look(7, find: nil, picture: true, maxEdge: 400, who: ada.key).0.look
        let (refused, _) = try await screen.act(act("select", "\(l).7", value: "Medium"), who: ada)
        #expect(refused.outcome == "refused")
        try FileManager.default.removeItem(atPath: "\(root)/batch-refused")
        // Disabled since the look: no click, no keys.
        l = try await screen.look(7, find: nil, picture: true, maxEdge: 400, who: ada.key).0.look
        FileManager.default.createFile(atPath: "\(root)/web-off", contents: nil)
        let batches = asked(root).components(separatedBy: #""name":"run_steps""#).count
        await #expect(throws: DeviceFailure("not-here", "That dropdown is disabled now.")) { try await screen.act(act("select", "\(l).7", value: "Medium"), who: ada) }
        #expect(asked(root).components(separatedBy: #""name":"run_steps""#).count == batches)
        await screen.stop()
    }

    /// A dropdown: in front, and done only when it shows exactly that.
    @Test func select() async throws {
        let (screen, _, root) = try screen()
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let (chosen, _) = try await screen.act(act("select", "1.3", value: "Green"), who: ada)
        #expect(chosen.outcome == "done" && chosen.shows == "Green" && chosen.front)
        // Exactly that, or not done.
        let (lower, _) = try await screen.act(act("select", "2.3", value: "green"), who: ada)
        #expect(lower.outcome == "sent" && lower.shows == "Green")
        #expect(asked(root).contains(#""name":"bring_to_front""#))
        let (missed, _) = try await screen.act(act("select", "3.3", value: "Gre"), who: ada)
        #expect(missed.outcome == "sent" && missed.shows == "Gre…")
        await #expect(throws: DeviceFailure("not-here", "select works on dropdowns; this is a TextField.")) { try await screen.act(act("select", "3.2", value: "x"), who: ada) }
        await screen.stop()
    }

    /// The person keeps using the Mac: nothing comes to the front.
    @Test func personBusy() async throws {
        let (screen, person, root) = try screen()
        person.idle = 0.1
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        await #expect(throws: DeviceFailure("person-busy")) { try await screen.act(act("select", "1.3", value: "Green"), who: ada) }
        #expect(!asked(root).contains("bring_to_front"))
        // In the background it goes on all the same.
        let (clicked, _) = try await screen.act(act("click", "1.1"), who: ada)
        #expect(clicked.outcome == "done")
        await screen.stop()
    }

    /// A stop ends a hand under way within a moment, lets go of what it
    /// held, and nothing after it is done.
    @Test func stopInTheMiddle() async throws {
        let (screen, person, _) = try screen()
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let start = Date.now
        let slow = Task { try await screen.act(act("click", "1.5"), who: ada) }
        try await Task.sleep(for: .milliseconds(300))
        await screen.stop()
        await #expect(throws: DeviceFailure("stopped")) { try await slow.value }
        #expect(Date.now.timeIntervalSince(start) < 2)
        #expect(person.letGo == 1)
        await screen.stop()
    }

    /// A point in the picture, and in front the window must be on top there.
    @Test func points() async throws {
        let (screen, _, root) = try screen()
        _ = try await screen.look(7, find: nil, picture: true, maxEdge: 400, who: ada.key)
        let (clicked, _) = try await screen.act(act("click", x: 20, y: 30), who: ada)
        #expect(clicked.outcome != "refused")
        #expect(asked(root).contains(#""x":20"#) && asked(root).contains(#""y":30"#))
        await #expect(throws: DeviceFailure("outside", "500,30 is outside the picture (400x300).")) { try await screen.act(act("click", x: 500, y: 30), who: ada) }
        // In front: on top there, by the screen's own list (here: window 7 everywhere).
        let (front, _) = try await screen.act(act("click", x: 40, y: 50, front: true), who: ada)
        #expect(front.front && front.outcome != "refused")
        #expect(asked(root).contains(#""delivery_mode":"foreground""#))
        await screen.stop()
    }

    /// Never somora itself.
    @Test func notOurs() async throws {
        let (screen, _, _) = try screen()
        await #expect(throws: DeviceFailure("protected")) { try await screen.open(app: "somora", file: nil, url: nil, who: ada) }
        await #expect(throws: DeviceFailure("protected")) { try await screen.open(app: "ai.somora.mac", file: nil, url: nil, who: ada) }
        await #expect(throws: DeviceFailure("not-here", "Only web addresses (http, https) are opened this way.")) { try await screen.open(app: nil, file: nil, url: "x-apple.systempreferences:com.apple.preference.security", who: ada) }
        let opened = try await screen.open(app: "Forms", file: nil, url: nil, who: ada)
        #expect(opened.outcome == "done" && opened.windows.map(\.id) == [7])
        await screen.stop()
    }

    /// An element and a point at once is refused, not guessed at.
    @Test func elementOrPoint() async throws {
        let (screen, _, root) = try screen()
        _ = try await screen.look(7, find: nil, picture: true, maxEdge: 400, who: ada.key)
        for verb in ["set", "select", "click"] {
            await #expect(throws: DeviceFailure("bad-request", "Give an element or a point, not both.")) { try await screen.act(act(verb, "1.2", value: "x", x: 10, y: 10), who: ada) }
        }
        #expect(!asked(root).contains("set_value"))
        await screen.stop()
    }

    /// Without a look before, a change in the window proves nothing.
    @Test func noLookNoProof() async throws {
        let (screen, _, _) = try screen()
        let (pressed, _) = try await screen.act(act("press", keys: "return"), who: ada)
        #expect(pressed.outcome == "sent")
        await screen.stop()
    }

    /// set is done only when the element shows the value: a program that
    /// takes it and shows nothing of it, while something else in the
    /// window changes, gets "sent" and what the element shows.
    @Test func setShowsOrNot() async throws {
        let (screen, _, root) = try screen()
        var (look, _) = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let (title, _) = try await screen.act(act("set", "\(look.look).2", value: "Hallo  Welt"), who: ada)
        #expect(title.outcome == "done" && title.notShown == nil && title.shows == nil, "\(title)")
        for confirmed in [false, true] {
            if confirmed { FileManager.default.createFile(atPath: "\(root)/set-confirmed", contents: nil) }
            (look, _) = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
            let (notes, _) = try await screen.act(act("set", "\(look.look).6", value: "Hallo\n\nTest"), who: ada)
            #expect(notes.outcome == "sent" && notes.notShown == true && notes.shows == "", "Cua said \(confirmed ? "confirmed" : "unverifiable"): \(notes)")
        }
        // Named after its text, as TextEdit's: found by its place, done.
        FileManager.default.createFile(atPath: "\(root)/takes-label", contents: nil)
        (look, _) = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let (named, _) = try await screen.act(act("set", "\(look.look).6", value: "Hallo\n\nTest"), who: ada)
        #expect(named.outcome == "done" && named.notShown == nil, "\(named)")
        #expect(ScreenRules.shows("Hallo Test", "Hallo\n\nTest ", label: nil))
        #expect(ScreenRules.shows(String(repeating: "a", count: 200) + "…", String(repeating: "a", count: 300), label: nil))
        #expect(ScreenRules.shows("0.5", "0.50", label: nil, number: true))
        #expect(!ScreenRules.shows("123", "00123", label: nil))
        #expect(!ScreenRules.shows("abc…", "abcdef", label: nil))
        #expect(!ScreenRules.shows("", "x", label: "Notes"))
        #expect(!ScreenRules.shows("Hallo", "Hallo Welt", label: nil))
        await screen.stop()
    }

    /// A program that takes the keyboard focus after a hand in the
    /// background: the person's window comes back, and the answer says so.
    /// Not when the person clicked meanwhile.
    @Test func focusGivenBack() async throws {
        let (screen, person, root) = try screen()
        let (look, _) = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let pid = try #require(Int32(String(contentsOfFile: "\(root)/pid", encoding: .utf8)))
        let (quiet, _) = try await screen.act(act("click", "\(look.look).1"), who: ada)
        #expect(quiet.tookFocus == nil && !asked(root).contains("bring_to_front"))
        person.steal = pid
        let (took, _) = try await screen.act(act("press", keys: "return"), who: ada)
        #expect(took.tookFocus == "back", "\(took)")
        #expect(asked(root).contains(#""name":"bring_to_front""#) && asked(root).contains(#""window_id":99"#) && asked(root).contains(#""pid":4242"#))
        // A program opened that comes to the front a moment later.
        person.steal = pid
        let opened = try await screen.open(app: "Forms", file: nil, url: nil, who: ada)
        #expect(opened.tookFocus == "back", "\(opened)")
        // Giving it back does not take: said.
        person.steal = pid
        person.sticks = true
        let (kept, _) = try await screen.act(act("press", keys: "return"), who: ada)
        #expect(kept.tookFocus == "kept", "\(kept)")
        person.sticks = false
        // The person clicked meanwhile: what is in front is theirs.
        person.steal = pid
        person.clicked = 0
        let before = asked(root).components(separatedBy: "bring_to_front").count
        let (theirs, _) = try await screen.act(act("press", keys: "return"), who: ada)
        #expect(theirs.tookFocus == nil && asked(root).components(separatedBy: "bring_to_front").count == before)
        await screen.stop()
    }

    /// In the program the person works in, a hand in the background waits
    /// for them to pause, and says so when they do not.
    @Test func samePersonWaits() async throws {
        let (screen, person, root) = try screen()
        let (look, _) = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let pid = try #require(Int32(String(contentsOfFile: "\(root)/pid", encoding: .utf8)))
        person.front = pid
        person.idle = 0
        await #expect(throws: DeviceFailure("person-busy", "Forms")) { try await screen.act(act("click", "\(look.look).1"), who: ada) }
        #expect(!asked(root).contains(#""name":"click""#))
        person.idle = 100
        let (clicked, _) = try await screen.act(act("click", "\(look.look).1"), who: ada)
        #expect(clicked.outcome == "done")
        // Another program than theirs: no wait.
        person.front = 4242
        person.idle = 0
        let (pressed, _) = try await screen.act(act("press", keys: "return"), who: ada)
        #expect(pressed.outcome == "sent")
        await screen.stop()
    }

    /// Of two alike, one gone: the address does not move to the other.
    @Test func twoAlike() {
        func e(_ i: Int) -> CuaDriver.Element { CuaDriver.Element(index: i, role: "AXButton", label: "Delete", value: nil, isEnabled: true, depth: 1, parent: 0, isShown: false, top: 0, left: 0) }
        #expect(ScreenRules.same(e(1), from: [e(1), e(2)], in: [e(5)]) == nil)
        #expect(ScreenRules.same(e(2), from: [e(1), e(2)], in: [e(5), e(6)])?.index == 6)
        #expect(ScreenRules.hasEmoji("hi 🐨") && !ScreenRules.hasEmoji("äöü ß – ok"))
    }

    /// A stop that came before the hand reached Cua: nothing goes out.
    @Test func stopBeforeCua() async throws {
        let (screen, _, root) = try screen()
        _ = try await screen.look(7, find: nil, picture: false, maxEdge: 400, who: ada.key)
        let halt = Flag()
        halt.set()
        let cua = await screen.cua
        await #expect(throws: CuaDriver.Failure.self) {
            try await CuaDriver.$halt.withValue(halt) { _ = try await cua.press(CuaDriver.Window(id: 7, pid: 1, app: "Forms", title: "", isOnScreen: true, order: 1, hasSize: true, isSystemMark: false), element: nil, at: .init(x: 1, y: 1), front: false) }
        }
        #expect(!asked(root).contains(#""name":"click""#))
        await screen.stop()
    }

    @Test func keys() {
        #expect(ScreenRules.keys("cmd+shift+s")! == ("s", ["cmd", "shift"]))
        #expect(ScreenRules.keys("Return")! == ("return", []))
        #expect(ScreenRules.keys("command+alt+left")! == ("left", ["cmd", "option"]))
        #expect(ScreenRules.keys("cmd+") == nil && ScreenRules.keys("hyper+x") == nil && ScreenRules.keys("cmd") == nil)
    }

    /// Cua says why it refused in two places: menus in `refusal`, input in
    /// the background beside the effect. Both reach the agent (2026-12-26:
    /// type into a background WhatsApp and Chrome came back as a bare "refused").
    @Test func refusalCodes() {
        func refusedBeside(_ code: String) -> [String: Any] {
            ["isError": true, "structuredContent": ["code": code, "effect": "refused", "pid": 1, "window_id": 2, "reason": "…", "escalation": ["recommended": "px", "reason": "…"]]]
        }
        #expect(CuaDriver.outcome(refusedBeside("background_unavailable"), front: false) == CuaDriver.Outcome(effect: .refused, code: "needs-front"))
        #expect(CuaDriver.outcome(refusedBeside("browser_field_needs_keystrokes"), front: false).code == "needs-front")
        #expect(CuaDriver.outcome(refusedBeside("target_focus_unconfirmed"), front: false).code == "no-focus")
        #expect(CuaDriver.outcome(refusedBeside("element_disabled"), front: false).code == "element_disabled")
        let inRefusal: [String: Any] = ["isError": true, "structuredContent": ["refusal": ["code": "menu_item_disabled", "message": "x"]]]
        #expect(CuaDriver.outcome(inRefusal, front: false).code == "no-menu-item")
        let bare: [String: Any] = ["structuredContent": ["effect": "refused"]]
        #expect(CuaDriver.outcome(bare, front: false).code == "refused")
        // A code beside an effect that is no refusal is not taken as a reason.
        let partial: [String: Any] = ["structuredContent": ["effect": "partial", "code": "type_text_incomplete"]]
        #expect(CuaDriver.outcome(partial, front: false).code == nil)
    }

    @Test func changes() {
        func e(_ i: Int, _ label: String, _ value: String? = nil) -> CuaDriver.Element {
            CuaDriver.Element(index: i, role: "AXTextField", label: label, value: value, isEnabled: true, depth: 1, parent: 0, isShown: false, top: 0, left: 0)
        }
        let (changed, removed) = ScreenRules.changes(from: [e(1, "A", "x"), e(2, "B"), e(3, "C")], to: [e(1, "A", "y"), e(2, "B"), e(3, "D")])
        #expect(changed.map(\.label) == ["A", "D"] && removed == 1)
    }

    private static let fakeCua = #"""
    #!/usr/bin/python3 -I
    import json, os, sys, time
    here = os.path.dirname(sys.argv[0])
    out = open(os.path.join(here, "asked"), "a")
    open(os.path.join(here, "pid"), "w").write(str(os.getpid()))
    state = {"snap": 0, "saved": False, "title": "", "color": "Red", "size": "Small", "web_on": True, "batch_refused": False}
    def element(i, role, label, value=None, x=0):
        e = {"element_index": i, "role": role, "label": label, "depth": 1, "parent_index": 0, "frame": {"x": 110 + x, "y": 110, "w": 50, "h": 20}}
        if value is not None: e["value"] = value
        return e
    def window():
        return {"window_id": 7, "pid": os.getpid(), "app_name": "Forms", "title": "New Entry", "is_on_screen": True, "z_index": 3, "bounds": {"x": 100, "y": 100, "width": 400, "height": 300}}
    def outcome(effect, **more):
        return {"structuredContent": dict({"effect": effect, "route": "accessibility", "delivery": {"mode": "background"}}, **more)}
    def refuse(code):
        return {"isError": True, "content": [{"type": "text", "text": code}], "structuredContent": {"refusal": {"code": code, "message": code}}}
    def token(a):
        t = a.get("element_token")
        if t is None: return None
        snap, row = t.split(":")
        if snap != "s%08x" % state["snap"]: return "stale"
        return int(row)
    for line in sys.stdin:
        m = json.loads(line)
        out.write(line); out.flush()
        if "id" not in m: continue
        p = m.get("params", {}); a = p.get("arguments", {}); name = p.get("name")
        r = {}
        if m["method"] == "initialize": r = {"protocolVersion": "2025-06-18", "capabilities": {}}
        elif name == "list_windows": r = {"structuredContent": {"windows": [window()]}}
        elif name == "get_window_state":
            state["snap"] += 1
            state["web_on"] = not os.path.exists(os.path.join(here, "web-off"))
            els = [{"element_index": 0, "role": "AXWindow", "title": "New Entry", "depth": 0, "frame": {"x": 100, "y": 100, "w": 400, "h": 300}},
                   element(1, "AXButton", "Save"), element(2, "AXTextField", "Title", state["title"], 60), element(3, "AXPopUpButton", "Color", state["color"], 120),
                   element(4, "AXButton", "Covered"), element(5, "AXButton", "Slow"), element(6, "AXTextArea", state.get("notes_label", "Notes"), state.get("notes", ""), 180),
                   dict(element(7, "AXPopUpButton", "Size", state["size"], 240), in_web_content=True, enabled=state["web_on"])]
            obs = [{"role": "AXStaticText", "label": "Saved", "parent_index": 0, "depth": 1}] if state["saved"] else []
            r = {"content": ([{"type": "image", "mimeType": "image/jpeg", "data": "anBlZw=="}] if a.get("include_screenshot") else []),
                 "structuredContent": {"window_title": "New Entry", "snapshot_id": "s%08x" % state["snap"], "total_element_count": len(els), "truncated": False,
                   "screenshot_width": 400 if a.get("include_screenshot") else None, "screenshot_height": 300 if a.get("include_screenshot") else None,
                   "window_bounds": {"x": 100, "y": 100, "width": 400, "height": 300}, "elements": els, "observations": obs}}
        elif name == "launch_app": r = {"structuredContent": {"pid": os.getpid(), "name": "Forms", "launch_state": {"requested": True, "process_running": True, "window_ready": True}, "windows": [window()]}}
        elif name == "bring_to_front": r = outcome("confirmed")
        elif name == "run_steps":
            # A web dropdown: a click, its entry key by key, Return.
            if os.path.exists(os.path.join(here, "batch-refused")): r = refuse("foreground_unavailable")
            else:
                st = a["steps"]
                typed = "".join(x["args"]["key"] for x in st if x["tool"] == "press_key" and x["args"]["key"] != "return")
                if st[0]["tool"] == "click" and a.get("session") and a.get("delivery_mode") == "foreground":
                    match = [c for c in ["Small", "Medium", "Large", "Größe"] if c.lower().startswith(typed)]
                    if match: state["size"] = match[0]
                r = {"structuredContent": {"executed": len(st), "failed_step": None, "ok": True, "total": len(st),
                     "steps": [{"index": i, "ok": True, "tool": x["tool"], "message": "Sent"} for i, x in enumerate(st)]}}
        else:
            row = token(a)
            if row == "stale": r = refuse("stale_element_token")
            elif name == "click" and row == 4: r = refuse("background_unavailable")
            elif name == "click" and row == 5:
                time.sleep(5); r = outcome("unverifiable")
            elif name == "click":
                if row == 1: state["saved"] = True
                r = outcome("unverifiable")
            elif name == "type_text" and (row == 6 or (row is None and state.get("focus") == 6)):
                # As in a web page: how many keys went is said only with an element.
                state["focus"] = 6; state["notes"] = state.get("notes", "") + a["text"]
                r = outcome("unverifiable", delivery=dict({"mode": "background"}, **({"delivered_count": len(a["text"])} if row == 6 else {})))
            elif name == "type_text":
                state["focus"] = row
                state["title"] += a["text"]
                r = outcome("confirmed", delivery={"mode": "background", "delivered_count": len(a["text"])}, committed="unproven")
            elif name == "set_value" and row == 2:
                state["title"] = a["value"]
                r = outcome("confirmed")
            elif name == "set_value" and row == 6 and os.path.exists(os.path.join(here, "takes-label")):
                # As TextEdit's text area: named after its text, no value.
                state["notes_label"] = a["value"].replace("\n", " ")
                r = outcome("confirmed", committed="unproven")
            elif name == "set_value" and row == 6:
                # As BBEdit's text: taken and not shown, while something
                # else in the window changes.
                state["saved"] = True
                r = outcome("confirmed" if os.path.exists(os.path.join(here, "set-confirmed")) else "unverifiable")
            elif name == "set_value":
                if row == 3:
                    match = [c for c in ["Red", "Green", "Greek"] if c.lower() == a["value"].lower()]
                    state["color"] = match[0] if match else a["value"] + "…"
                r = outcome("confirmed")
            else: r = outcome("unverifiable")
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)
    """#
}
