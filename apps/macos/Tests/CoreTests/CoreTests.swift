import Foundation
import Testing
@testable import SomoraCore

@Suite struct Addresses {
    @Test func typedAddresses() {
        #expect(ServerAddress("somora.example")?.url.absoluteString == "http://somora.example:18737")
        #expect(ServerAddress(" 192.0.2.7:9000 ")?.url.absoluteString == "http://192.0.2.7:9000")
        #expect(ServerAddress("https://somora.example/web/")?.url.absoluteString == "https://somora.example")
        #expect(ServerAddress("http://127.0.0.1:18737")?.key == nil)
        for bad in ["", "  ", "ftp://somora.example", "http://", "file:///etc/hosts"] { #expect(ServerAddress(bad) == nil, "\(bad)") }
    }

    @Test func keyLink() {
        let a = ServerAddress("https://somora.example:18737/web/#key=abc-123_X")
        #expect(a?.url.absoluteString == "https://somora.example:18737")
        #expect(a?.key == "abc-123_X")
        #expect(ServerAddress("http://somora.example/web/#key=")?.key == nil)
    }

    @Test func ownPages() {
        let server = URL(string: "https://somora.example")!
        #expect(ServerAddress.isSame(URL(string: "https://SOMORA.example:443/web/")!, as: server))
        #expect(!ServerAddress.isSame(URL(string: "http://somora.example/web/")!, as: server))
        #expect(!ServerAddress.isSame(URL(string: "https://somora.example.evil.test/")!, as: server))
    }
}

@Suite struct Views {
    @Test func addressThereAndBack() {
        let server = URL(string: "http://127.0.0.1:18737")!
        for view in [SingleView.chat(agent: "ada", session: "20260923-130655_plan"), .file(path: "/home/ada/a+b & c/Übersicht #1?.md"), .panel(name: "media")] {
            let url = view.url(on: server)
            #expect(url.path() == "/web/")
            #expect(!url.absoluteString.contains("+"))
            #expect(SingleView(url: url) == view)
        }
        #expect(SingleView(url: URL(string: "http://h/web/")!) == nil)
        // A desktop window by its name; nothing else gets through as one.
        #expect(SingleView(message: ["view": "panel", "panel": "projects"]) == .panel(name: "projects"))
        for bad in ["", "Media", "../x", "a b", "media?x=1", String(repeating: "a", count: 41)] {
            #expect(SingleView(message: ["view": "panel", "panel": bad]) == nil)
        }
        #expect(SingleView.panel(name: "media").isSame(as: .panel(name: "media")) && !SingleView.panel(name: "media").isSame(as: .panel(name: "sessions")))
        #expect(SingleView(url: URL(string: "http://h/web/?view=chat&agent=ada")!) == .chat(agent: "ada", session: "main"))
    }

    @Test func sameSession() {
        #expect(Session.isSame("20260923-130655_final-0923", "final-0923"))
        #expect(!Session.isSame("20260923-130655_cockpit-final-0923", "final-0923"))
        #expect(!Session.isSame("release_plan", "plan"), "a name may hold an underscore")
        #expect(!Session.isSame("20260923-130655_review_main", "main"))
        #expect(!Session.isSame("20260923-130655_plan", "20260924-130655_plan"))
        #expect(Session.name("20260923-130655_plan") == "plan")
        #expect(!SingleView.chat(agent: "ada", session: "main").isSame(as: .chat(agent: "bob", session: "main")))
    }
}

@Suite struct Messages {
    @Test func known() {
        #expect(PageMessage(["type": "openChat", "agent": "ada", "session": "main"]) == .openChat(agent: "ada", session: "main"))
        #expect(PageMessage(["type": "openTerminal"]) == .openTerminal(tmux: nil, target: nil))
        #expect(PageMessage(["type": "openTerminal", "target": "box"]) == .openTerminal(tmux: nil, target: "box"))
        #expect(PageMessage(["type": "openTerminal", "tmux": "build", "target": "box"]) == .openTerminal(tmux: "build", target: "box"))
        #expect(PageMessage(["type": "openWindow", "view": ["view": "file", "path": "/a"], "title": "a", "width": 500.0]) == .openWindow(.file(path: "/a"), title: "a", width: 500, height: nil, draft: nil))
    }

    @Test func refused() {
        #expect(PageMessage("openTerminal") == nil)
        #expect(PageMessage(["type": "run", "command": "ls"]) == nil)
        #expect(PageMessage(["type": "openChat", "agent": "ada"]) == nil)
        #expect(PageMessage(["type": "openTerminal", "tmux": ""]) == nil, "a broken name is no shell")
        #expect(PageMessage(["type": "openTerminal", "target": ""]) == nil)
        #expect(PageMessage(["type": "openTerminal", "tmux": String(repeating: "x", count: 500)]) == nil)
        #expect(PageMessage(["type": "preference", "key": "somora-web-layout", "value": "{}"]) == nil)
    }
}

@Suite struct Events {
    private func parse(_ text: String) -> [EventStreamParser.Event] {
        var parser = EventStreamParser()
        return text.utf8.compactMap { parser.feed($0) }
    }

    @Test func stream() {
        let events = parse("event: status\ndata: {}\n\n: note\n\nevent: turn\r\ndata: {\"agent\":\"ada\",\"session\":\"main\",\"unreadAt\":\"2\"}\r\n\r\ndata: a\ndata: ü\n\nevent: half\ndata: x")
        #expect(events.count == 3)
        #expect(ActivityEvent(events[0]) == .connected)
        #expect(ActivityEvent(events[1]) == .turn(SessionRef(agent: "ada", session: "main"), unreadAt: "2"))
        #expect(events[2] == .init(name: "message", data: "a\nü"))
        #expect(ActivityEvent(.init(name: "streaming", data: "null")) == nil)
        #expect(ActivityEvent(.init(name: "something-new", data: "{}")) == nil)
    }

    @Test func marks() {
        let main = SessionRef(agent: "ada", session: "main"), plan = SessionRef(agent: "ada", session: "plan")
        var a = Activity()
        a.apply(.streaming(main, isStart: true))
        #expect(a.sessionToOpen(for: "ada") == "main")
        a.apply(.turn(plan, unreadAt: "2026-01-02"))
        #expect(a.unread == [plan])
        #expect(a.sessionToOpen(for: "ada") == "plan")
        // The list was read before the event: it must not take the mark back.
        a.merge([plan: .init(unreadAt: "2026-01-01", seenAt: "2026-01-01"), main: .init()])
        #expect(a.unread == [plan])
        a.apply(.seen(plan, seenAt: "2026-01-03"))
        #expect(a.unread.isEmpty)
        // New while the list was on its way: kept. Gone from the next one: gone.
        let new = SessionRef(agent: "ada", session: "new")
        a.listIsAskedFor()
        a.apply(.turn(new, unreadAt: "2026-01-04"))
        a.merge([main: .init(), plan: .init()])
        #expect(a.unread == [new])
        a.listIsAskedFor()
        a.merge([main: .init(), plan: .init()])
        #expect(a.unread.isEmpty)
        a.apply(.questionOpen(main, id: "q", text: "?"))
        #expect(a.sessionToOpen(for: "ada") == "main")
        a.apply(.connected)
        #expect(a.working.isEmpty && a.asking.isEmpty)
        #expect(a.sessionToOpen(for: "bob") == "main")
    }

    @Test func whichSessionAndWhatState() {
        let old = SessionRef(agent: "ada", session: "20261201-090000_zeta"), new = SessionRef(agent: "ada", session: "20261220-090000_alpha")
        var a = Activity()
        a.apply(.turn(old, unreadAt: "2026-12-21T10:00:00Z"))
        a.apply(.turn(new, unreadAt: "2026-12-21T09:00:00Z"))
        // The newest reply, not the id that sorts last.
        #expect(a.sessionToOpen(for: "ada") == old.session)
        a.apply(.streaming(new, isStart: true))
        // Working does not hide unread.
        #expect(a.states(of: "ada") == ["working", "unread"])
        #expect(a.states(of: "ada", session: new.session) == ["working", "unread"])
        #expect(a.states(of: "bob").isEmpty)
    }

    @Test func recentSessions() {
        let rows = [
            RecentSession(id: "main", slug: "main", isMain: true, lastActivity: "2026-12-23"),
            RecentSession(id: "a", slug: "alpha", isMain: false, lastActivity: "2026-12-20"),
            RecentSession(id: "b", slug: nil, isMain: false, lastActivity: "2026-12-22"),
            RecentSession(id: "c", slug: "gamma", isMain: false, lastActivity: nil),
            RecentSession(id: "d", slug: "delta", isMain: false, lastActivity: "2026-12-21"),
        ]
        let picked = RecentSession.pick(rows)
        #expect(picked.map(\.id) == ["b", "d", "a"])
        #expect(picked[0].title == "b")
        #expect(picked[1].title == "delta")
    }

    @Test func serverVersions() {
        #expect(ServerVersion.satisfies("2026.1221.4", minimum: "2026.1221.4"))
        #expect(ServerVersion.satisfies("2026.1221.10", minimum: "2026.1221.4"))
        #expect(ServerVersion.satisfies("2027.105.1", minimum: "2026.1221.4"))
        #expect(!ServerVersion.satisfies("2026.1217.1", minimum: "2026.1221.4"))
        #expect(!ServerVersion.satisfies("2026.930.9", minimum: "2026.1221.4"))
        #expect(!ServerVersion.satisfies(nil, minimum: "2026.1221.4"))
        #expect(ServerVersion.satisfies("2026.1221.4", minimum: "0"))
    }

    @Test func replies() {
        func e(_ kind: String, _ text: String, from: String? = nil) -> HistoryEvent { .init(kind: kind, text: text, from_agent: from) }
        #expect(ReplyNotice.text(in: [e("user_message", "hi"), e("tool_call", ""), e("assistant_message", "## Done\n\n- see [plan](/x) **now**"), e("turn_end", "")]) == "Done see plan now")
        #expect(ReplyNotice.text(in: [e("user_message", "hi", from: "bob"), e("assistant_message", "ok")]) == nil, "between agents")
        #expect(ReplyNotice.text(in: [e("assistant_message", "old"), e("user_message", "hi")]) == nil, "nothing said yet")
        #expect(ReplyNotice.text(in: [e("user_message", "hi"), e("assistant_message", " ")]) == nil)
        #expect(ReplyNotice.plain(String(repeating: "wort ", count: 100)).count == 240)
        #expect(ReplyNotice.plain("Run:\n```sh\nrm x\n```\nthen 2 * 3") == "Run: … then 2 * 3")
    }

    @Test func inbox() {
        func e(_ key: String, _ at: Double, read: Double? = nil) -> InboxEntry { .init(key: key, title: key, text: "", firstSeen: at, readAt: read) }
        var inbox = InboxAnnouncer()
        #expect(inbox.news(in: [e("a", 1)]).isEmpty, "there before the app")
        #expect(inbox.news(in: [e("a", 1), e("b", 2), e("c", 2, read: 3)]).map(\.key) == ["b"])
        #expect(inbox.news(in: [e("a", 1), e("b", 2)]).isEmpty)
        #expect(inbox.news(in: [e("b", 9)]).map(\.key) == ["b"], "came back")
        var card = e("c", 1)
        card.url = "somora:card/home%20lab/HL-3"
        #expect(card.card?.project == "home lab" && card.card?.id == "HL-3")
        card.url = "https://example.com"
        #expect(card.card == nil)
    }
}

@Suite struct Terminals {
    @Test func addresses() {
        let server = URL(string: "https://somora.example:18737")!
        #expect(TerminalAccess(server: server).attachURL.absoluteString == "wss://somora.example:18737/terminal/attach")
        let shell = TerminalAccess(server: URL(string: "http://h:1")!, target: "box")
        #expect(shell.attachURL.absoluteString == "ws://h:1/terminal/attach?target=box")
        #expect(shell.title == "shell on box · somora")
        let remote = TerminalAccess(server: URL(string: "http://h:1")!, tmux: "a+b c", target: "box")
        #expect(remote.attachURL.absoluteString == "ws://h:1/tmux/attach?session=a%2Bb%20c&target=box&grow=1")
        #expect(remote.title == "a+b c on box · somora")
    }

    @Test func ticketsWorkOnce() {
        var book = TicketBook()
        let access = TerminalAccess(server: URL(string: "http://h:1")!, key: "k")
        let ticket = book.issue(access)
        #expect(book.redeem("other") == nil)
        #expect(book.redeem(ticket) == access)
        #expect(book.redeem(ticket) == nil)
        let late = book.issue(access, now: Date(timeIntervalSinceNow: -61))
        #expect(book.redeem(late) == nil)
    }

    @Test func endings() {
        #expect(TerminalEnd.final(closeCode: 1000, reason: "") == "")
        #expect(TerminalEnd.final(closeCode: 1008, reason: "no such session") == "no such session")
        for code in [1006, 1001, 4000, 4001, 4002] { #expect(TerminalEnd.final(closeCode: code, reason: "x") == nil) }
        #expect(TerminalEnd.retryDelay(attempt: 1) == 1 && TerminalEnd.retryDelay(attempt: 99) == 15)
    }
}

@Suite struct KeyFileTests {
    @Test func keepsOneKeyPerServerForItsOwnerOnly() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: "somora-keys-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = KeyFile(url: folder.appending(path: "keys.json"))
        let a = URL(string: "https://a.example:1")!, b = URL(string: "https://b.example:1")!
        #expect(file.key(for: a) == nil)
        try file.set("one", for: a)
        try file.set("two", for: b)
        try file.set("three", for: a)
        #expect(file.key(for: a) == "three" && file.key(for: b) == "two")
        let rights = try FileManager.default.attributesOfItem(atPath: file.url.path)[.posixPermissions] as? Int
        #expect(rights == 0o600)
        try file.set(nil, for: a)
        #expect(file.key(for: a) == nil && file.key(for: b) == "two")
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["keys.json"])
    }
}
