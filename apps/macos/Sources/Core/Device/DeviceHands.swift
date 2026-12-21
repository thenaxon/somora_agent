import AppKit
import Foundation

/// What agents do with the windows here: open programs and use their
/// windows, one hand at a time, as long as their turn has the screen.
/// Every rule of it is here; Cua only carries out the hand.
extension DeviceScreen {
    // MARK: Opening

    func opening(app: String?, file: String?, url: String?, who: ScreenWho) async throws -> ScreenOpened {
        let stops = try await check()
        try takeControl(who)
        await takeHand()
        defer { giveHand() }
        try await validate(stops)
        var urls: [String] = []
        if let file {
            let path = (file as NSString).expandingTildeInPath
            guard FileManager.default.fileExists(atPath: path) else { throw DeviceFailure("ENOENT", "No such file: \(file)") }
            urls.append(path)
        }
        if let url {
            // Web addresses only: other kinds open settings and programs of their own.
            guard let address = URL(string: url), ["http", "https"].contains(address.scheme?.lowercased() ?? "") else { throw DeviceFailure("not-here", "Only web addresses (http, https) are opened this way.") }
            urls.append(url)
        }
        var bundle: String?, name: String?
        if let app, !app.isEmpty {
            if ScreenRules.isBundleName(app) { bundle = app } else { name = app }
        } else {
            guard let first = urls.first else { throw DeviceFailure("bad-request", "Nothing to open was given.") }
            let target = first.hasPrefix("/") ? URL(fileURLWithPath: first) : URL(string: first)
            guard let target, let program = NSWorkspace.shared.urlForApplication(toOpen: target) else { throw DeviceFailure("no-app", "No program on this Mac opens that.") }
            bundle = Bundle(url: program)?.bundleIdentifier
            if bundle == nil { name = program.path(percentEncoded: false) }
        }
        if ScreenRules.isOurs(bundle: bundle, name: name) { throw DeviceFailure("protected") }
        // Starting a program can take the focus, whatever Cua tries.
        try await quiet(stops)
        try holds(who)
        let earlier = person.focusNow()
        let started = ContinuousClock.now
        let launched = try await step(stops) { try await cua.launch(bundle: bundle, name: name, open: urls) }
        handDone(who)
        // It took the focus after all, at once or a moment later (Chrome
        // with an address, measured): back to what the person had.
        let tookFocus = await giveFocusBack(earlier, from: launched.pid, window: nil, since: started, stops: stops)
        // Its windows only: somora's own and those where macOS asks are
        // never shown, whatever opened them.
        let windows = launched.windows.filter { !Self.isHidden($0) && $0.hasSize && !$0.isSystemMark }
        // A program that runs says nothing of the file or address it was
        // given: that is only on its way.
        return ScreenOpened(
            outcome: launched.isRunning && urls.isEmpty ? "done" : "sent", app: launched.name,
            windows: windows.map { ScreenWindow(id: $0.id, app: $0.app, title: $0.title, front: nil, onScreen: $0.isOnScreen) },
            tookFocus: tookFocus)
    }



    // MARK: Acting

    func acting(_ act: ScreenAct, who: ScreenWho) async throws -> (ScreenActed, Data?) {
        try await CuaDriver.$session.withValue(Self.session(who.key)) { try await actingAs(act, who: who) }
    }

    private func actingAs(_ act: ScreenAct, who: ScreenWho) async throws -> (ScreenActed, Data?) {
        let stops = try await check()
        try takeControl(who)
        await takeHand()
        defer { giveHand() }
        try await validate(stops)
        try holds(who)
        let all = try await step(stops) { try await cua.windows() }
        guard let window = all.first(where: { $0.id == act.window }) else { throw DeviceFailure("no-window", "Window w\(act.window) is closed.") }
        if Self.isHidden(window) { throw DeviceFailure("protected") }
        let (before, rows) = try await planned(act, window: window, who: who)
        let plan = try plan(act, before: before, rows: rows, window: window)
        // In the program the person works in, a hand in the background can
        // still move its focus to the agent's window (Chrome, a new tab):
        // only while they pause.
        let samePerson = !plan.front && person.front() == window.pid
        if plan.needsQuiet || samePerson { try await quiet(stops, program: samePerson ? window.app : nil) }
        try holds(who)
        var points = ScreenPoints()
        // Cua reads points in its last picture of the window: no other
        // look of it may come between.
        if plan.usesPoints { await pointing(window.id) }
        defer { if plan.usesPoints { pointed(window.id) } }
        if plan.usesPoints {
            points = try await pointsNow(act, before: before, plan: plan, window: window, who: who, stops: stops)
            try holds(who)
        }
        var done: ScreenDone
        do {
            done = try await carry(act, plan: plan, window: window, before: before, points: points, who: who, stops: stops)
        } catch let failure as DeviceFailure where ["cut-short", "person-stepped-in", "stopped"].contains(failure.code) {
            // Some of it may have gone: looks from before are old for others.
            handDone(who)
            throw failure
        }
        // Nothing was sent: the window is as it was, and so are the addresses.
        if done.result.outcome == "refused" { return (done.result, nil) }
        handDone(who)
        // Sent: whatever comes now is no reason to say nothing happened.
        var after = ScreenAfter()
        do {
            try await validate(stops)
            // What the window shows now, against what the hand was planned from.
            let seen = try await afterwards(act, window: window, before: before, who: who, stops: stops, all: all)
            // Locked or a right taken meanwhile: nothing of the window leaves.
            try await validate(stops)
            after = seen
            if after.look == nil, after.closed != true { done.result.incomplete = "the window could not be looked at after this" }
        } catch let failure as DeviceFailure {
            done.result.incomplete = "the window could not be looked at after this: \(ScreenRules.afterwardsWhy[failure.code] ?? failure.code)"
        } catch {
            done.result.incomplete = "the window could not be looked at after this"
        }
        done.result.look = after.look
        done.result.changed = after.changed
        done.result.removed = after.removed
        done.result.closed = after.closed
        done.result.opened = after.opened
        done.result.picture = after.picture
        if let incomplete = after.incomplete { done.result.incomplete = incomplete }
        if act.verb == "select" {
            let shows = after.value(of: plan.element, before: before?.cua.elements ?? [])
            done.result.shows = shows
            // The dropdown shows exactly that, or it is not done.
            done.result.outcome = shows != nil && shows == act.value ? "done" : "sent"
        } else if act.verb == "set", plan.element?.role != "AXSecureTextField" {
            // The element shows the value, or it is not done: some programs
            // take a value and show nothing of it (BBEdit's text, 2026-12-21).
            // A change elsewhere in the window proves nothing here.
            let shown = after.shown(of: plan.element, before: before?.cua.elements ?? [])
            if let shown, ScreenRules.shows(shown.value ?? "", act.value ?? "", label: shown.label, number: ["AXSlider", "AXIncrementor"].contains(shown.role)) {
                done.result.outcome = "done"
            } else {
                done.result.outcome = "sent"
                if let shown {
                    done.result.notShown = true
                    done.result.shows = shown.value ?? ""
                }
            }
        } else if act.verb != "set", done.result.outcome == "sent", done.unsure, after.hasChanged, let before, before.cua.isComplete, after.isComplete {
            // Cua could not tell; the window, looked at whole before and
            // after, shows that something came of it.
            done.result.outcome = "done"
        }
        return (done.result, after.pictureData)
    }

    /// The look the hand comes from: this session's newest of the window,
    /// from the Cua that runs now, with nobody else's hand since. An
    /// address from an earlier look counts when only somora looked since,
    /// after this session's own hands, and its element is still there.
    /// Gives the rows of the addresses in that newest look.
    func planned(_ act: ScreenAct, window: CuaDriver.Window, who: ScreenWho) async throws -> (ScreenSeen?, [String: Int]) {
        let addresses = [act.element, act.to].compactMap { $0 }
        let usesPoint = act.x != nil || act.toX != nil
        guard !addresses.isEmpty || usesPoint else { return (newestSeen(window.id, who), [:]) }
        guard let number = newest[who.key]?[window.id], let record = seen[who.key]?[number] else {
            if let address = addresses.first { throw DeviceFailure("stale", "[\(address)]") }
            throw DeviceFailure("no-look", "Look at window w\(window.id) first.")
        }
        var rows: [String: Int] = [:]
        var from = number
        for address in addresses {
            guard let (look, index) = ScreenRules.address(address) else { throw DeviceFailure("bad-request", "\(address) is no address; they look like 7.12.") }
            guard let row = translated(index, from: look, to: number, who: who) else { throw DeviceFailure("stale", "[\(address)]") }
            rows[address] = row
            from = min(from, look)
        }
        let label = addresses.first.map { "[\($0)]" } ?? "look \(number)"
        guard await cua.run == record.cua.run else { throw DeviceFailure("stale", label) }
        let since = seen[who.key]?[from]?.after ?? record.after
        guard !lastHand.contains(where: { $0.key != who.key && $0.value > since }) else { throw DeviceFailure("stale", label) }
        return (record, rows)
    }

    /// An element of an earlier look, found in a later one that somora
    /// took after hands: the same kind, name and depth, at the same place
    /// among those like it. Nil when it is gone or a look of the agent's
    /// own came between.
    func translated(_ row: Int, from look: Int, to newest: Int, who: ScreenWho) -> Int? {
        guard let mine = seen[who.key] else { return nil }
        var chain: [ScreenSeen] = []
        var at = newest
        while at != look {
            guard let record = mine[at], let earlier = record.follows else { return nil }
            chain.append(record)
            at = earlier
        }
        guard var current = mine[look], current.cua.elements.contains(where: { !$0.isShown && $0.index == row }) else { return nil }
        var index = row
        for next in chain.reversed() {
            let usable = current.cua.elements.filter { !$0.isShown }
            guard let element = usable.first(where: { $0.index == index }) else { return nil }
            let alike = usable.filter { ScreenRules.sameKey($0) == ScreenRules.sameKey(element) }
            guard let place = alike.firstIndex(where: { $0.index == index }) else { return nil }
            let there = next.cua.elements.filter { !$0.isShown && ScreenRules.sameKey($0) == ScreenRules.sameKey(element) }
            // Of two alike, one gone: which one is not known.
            guard place < there.count, alike.count == there.count || there.count == 1 && alike.count == 1 else { return nil }
            index = there[place].index
            current = next
        }
        return index
    }

    private func newestSeen(_ window: Int, _ who: ScreenWho) -> ScreenSeen? {
        newest[who.key]?[window].flatMap { seen[who.key]?[$0] }
    }


    // MARK: The plan


    /// What the hand needs, checked before anything is sent.
    func plan(_ act: ScreenAct, before: ScreenSeen?, rows: [String: Int], window: CuaDriver.Window) throws -> ScreenPlan {
        let element = { (address: String?) throws -> CuaDriver.Element? in
            guard let address else { return nil }
            guard let row = rows[address], let found = before?.cua.elements.first(where: { !$0.isShown && $0.index == row }) else { throw DeviceFailure("no-element", "[\(address)]") }
            return found
        }
        let found = try element(act.element)
        let usesPoints = act.x != nil || act.y != nil || act.toX != nil || act.toY != nil || act.verb == "drag"
        var plan = ScreenPlan(
            // With points Cua is looked at afresh first, which ends this look's names.
            element: found, token: usesPoints ? nil : found.flatMap { e in before?.cua.snapshot.map { CuaDriver.Token(snapshot: $0, row: e.index) } },
            toElement: try element(act.to), front: act.front, needsQuiet: act.front,
            usesPoints: usesPoints)
        if (act.x == nil) != (act.y == nil) || (act.toX == nil) != (act.toY == nil) { throw DeviceFailure("bad-request", "A point needs both x and y.") }
        if found != nil && act.x != nil || act.to != nil && act.toX != nil { throw DeviceFailure("bad-request", "Give an element or a point, not both.") }
        if act.verb != "drag", act.to != nil || act.toX != nil { throw DeviceFailure("bad-request", "Only drag has an end.") }
        if found != nil, plan.token == nil, !usesPoints { throw DeviceFailure("stale", "[\(act.element ?? "")]") }
        let program = Program(window.pid)
        switch act.verb {
        case "click", "double_click", "right_click":
            guard found != nil || act.x != nil else { throw DeviceFailure("bad-request", "\(act.verb) needs an element or a point.") }
        case "type":
            guard let text = act.text, !text.isEmpty else { throw DeviceFailure("bad-request", "type needs text.") }
            // Measured: Chrome takes emoji only in front.
            if program?.bundle?.hasPrefix("com.google.Chrome") == true, ScreenRules.hasEmoji(text) {
                plan.front = true
                plan.needsQuiet = true
            }
        case "set":
            guard let found, plan.token != nil, act.value != nil else { throw DeviceFailure("bad-request", "set needs an element and a value.") }
            // It goes to the element itself, never to the front.
            plan.front = false
            plan.needsQuiet = false
            // Cua would rename files in Finder through Apple's scripting, and
            // choose in dropdowns on ways of its own.
            guard Self.settable.contains(found.role) else { throw DeviceFailure("not-here", "set works on text fields and sliders; for a dropdown use select, for anything else click and type.") }
            guard program?.bundle != "com.apple.finder" else { throw DeviceFailure("not-here", "set does not work in Finder; click and type there.") }
        case "select":
            guard let found, plan.token != nil, let value = act.value, !value.isEmpty else { throw DeviceFailure("bad-request", "select needs a dropdown and a value.") }
            // A web page's menu gets the name key by key, in one Cua batch of
            // at most 64 steps (click and Return included).
            guard !found.inWeb || value.count <= 60 else { throw DeviceFailure("bad-request", "select in a web page takes an entry's name of at most 60 characters.") }
            guard found.role == "AXPopUpButton" else { throw DeviceFailure("not-here", "select works on dropdowns; this is a \(found.role.replacingOccurrences(of: "AX", with: "")).") }
            // Measured: chosen in front, it arrives; in the background, not.
            plan.front = true
            plan.needsQuiet = true
        case "press":
            guard let keys = act.keys, let (key, modifiers) = ScreenRules.keys(keys) else { throw DeviceFailure("bad-request", "press needs keys like \"return\" or \"cmd+s\".") }
            plan.key = key
            plan.modifiers = modifiers
        case "scroll":
            guard ["up", "down", "left", "right"].contains(act.direction ?? "") else { throw DeviceFailure("bad-request", "scroll needs a direction: up, down, left or right.") }
        case "drag":
            guard found != nil || act.x != nil, plan.toElement != nil || act.toX != nil else { throw DeviceFailure("bad-request", "drag needs where it starts and where it ends.") }
        case "menu":
            guard let path = act.menu, !path.isEmpty, path.count <= 16 else { throw DeviceFailure("bad-request", "menu needs a path like File > Save.") }
            // A menu can take the focus even when it does not come forward.
            plan.needsQuiet = true
        default:
            throw DeviceFailure("unknown-operation", "This version of the somora app does not know the hand '\(act.verb)'.")
        }
        return plan
    }



    // MARK: Points

    /// Points in pixels of a picture Cua takes now, in the size of the
    /// look's: the agent pointed into that one. A window that changed its
    /// size since is looked at again first.
    func pointsNow(_ act: ScreenAct, before: ScreenSeen?, plan: ScreenPlan, window: CuaDriver.Window, who: ScreenWho, stops: Int) async throws -> ScreenPoints {
        // The agent points into the last picture it got: somora's looks
        // after its hands may have come without one.
        var pictured = before
        while let look = pictured, look.cua.width == 0, let earlier = look.follows { pictured = seen[who.key]?[earlier] }
        guard let before = pictured, let bounds = before.cua.bounds, before.cua.width > 0, before.cua.height > 0 else { throw DeviceFailure("no-look", "Look at window w\(window.id) with its picture first.") }
        let now = try await step(stops) { try await cua.look(window, find: nil, picture: true, maxEdge: max(before.cua.width, before.cua.height), session: Self.session(who.key)) }
        guard let nowBounds = now.bounds, abs(now.width - before.cua.width) <= 1, abs(now.height - before.cua.height) <= 1, abs(nowBounds.width - bounds.width) < 1, abs(nowBounds.height - bounds.height) < 1 else {
            throw DeviceFailure("stale", "look \(before.look)")
        }
        let perPoint = Double(before.cua.width) / bounds.width
        let point = { (x: Double?, y: Double?, element: CuaDriver.Element?) throws -> CuaDriver.Point? in
            if let x, let y {
                guard x >= 0, y >= 0, x < Double(before.cua.width), y < Double(before.cua.height) else { throw DeviceFailure("outside", "\(Int(x)),\(Int(y)) is outside the picture (\(before.cua.width)x\(before.cua.height)).") }
                return CuaDriver.Point(x: x, y: y)
            }
            // Elements come from the look just taken: where the window is now.
            guard let frame = element?.frame else { return nil }
            let middle = frame.middle
            return CuaDriver.Point(x: (middle.x - nowBounds.x) * perPoint, y: (middle.y - nowBounds.y) * perPoint)
        }
        // Elements where they are now, not where they were at the look.
        let fresh = { (e: CuaDriver.Element?) throws -> CuaDriver.Element? in
            guard let e else { return nil }
            guard let found = ScreenRules.same(e, from: before.cua.elements, in: now.elements) else { throw DeviceFailure("stale", "look \(before.look)") }
            return found
        }
        let from = try point(act.x, act.y, act.verb == "drag" ? fresh(plan.element) : nil)
        let to = try point(act.toX, act.toY, fresh(plan.toElement))
        if act.verb == "drag", from == nil || to == nil { throw DeviceFailure("no-element", "That element has no place in the window to drag from or to.") }
        // Where they are on the screen, by the window as it is now.
        let perPixel = nowBounds.width / Double(max(now.width, 1))
        let place = { (p: CuaDriver.Point?) in p.map { CuaDriver.Point(x: nowBounds.x + $0.x * perPixel, y: nowBounds.y + $0.y * perPixel) } }
        return ScreenPoints(from: from, to: to, fromOnScreen: place(from), toOnScreen: place(to))
    }

    // MARK: Carrying it out


    func carry(_ act: ScreenAct, plan: ScreenPlan, window: CuaDriver.Window, before: ScreenSeen?, points: ScreenPoints, who: ScreenWho, stops: Int) async throws -> ScreenDone {
        let cua = cua
        let token = plan.token
        let front = plan.front
        var arrived: Int?, of: Int?
        let outcome: CuaDriver.Outcome
        var tookFocus: String?
        // A point clicked in front must be in this window, and the window on top there.
        let pointInFront = front && points.from != nil && act.verb != "drag"
        if act.verb == "select" || pointInFront || (act.verb == "drag" && front) || (act.verb == "type" && front && (act.text?.count ?? 0) > Self.piece) {
            outcome = try await inFront(window, stops: stops) { [self] settledAt in
                if let from = points.fromOnScreen { try self.onTop(window, from) }
                if act.verb == "drag", let to = points.toOnScreen { try self.onTop(window, to) }
                switch act.verb {
                case "select" where plan.element?.inWeb == true:
                    // A web page's dropdown: looked at again now that it is in
                    // front, then clicked, its entry typed, Return, in one go.
                    guard let wanted = plan.element, let before else { throw DeviceFailure("bad-request", "select needs a dropdown and a value.") }
                    // No other look of the window between this one and the click.
                    await self.pointing(window.id)
                    defer { self.pointed(window.id) }
                    let fresh = try await self.step(stops) { try await cua.look(window, find: nil, picture: true, maxEdge: 0, session: Self.session(who.key)) }
                    guard let now = ScreenRules.same(wanted, from: before.cua.elements, in: fresh.elements), now.inWeb, now.role == "AXPopUpButton", let frame = now.frame, let bounds = fresh.bounds, fresh.width > 0, bounds.width > 0 else { throw DeviceFailure("stale", "look \(before.look)") }
                    // A click on a disabled one opens nothing; the keys after it would go elsewhere on the page.
                    guard now.isEnabled else { throw DeviceFailure("not-here", "That dropdown is disabled now.") }
                    let middle = frame.middle
                    try self.onTop(window, CuaDriver.Point(x: middle.x, y: middle.y))
                    try self.personStill(since: settledAt)
                    // The turn may have let go while it looked.
                    try self.holds(who)
                    let perPoint = Double(fresh.width) / bounds.width
                    let point = CuaDriver.Point(x: (middle.x - bounds.x) * perPoint, y: (middle.y - bounds.y) * perPoint)
                    return try await self.guarded(stops) { try await cua.chooseInWeb(window, at: point, value: act.value ?? "") }
                case "select":
                    guard let token else { throw DeviceFailure("bad-request", "select needs a dropdown and a value.") }
                    return try await self.guarded(stops) { try await cua.set(window, element: token, value: act.value ?? "") }
                case "drag":
                    guard let from = points.from, let to = points.to else { throw DeviceFailure("bad-request", "drag needs where it starts and where it ends.") }
                    return try await self.guarded(stops, letGo: true) { try await cua.drag(window, from: from, to: to, modifiers: [], front: true) }
                case "type":
                    let (outcome, count) = try await self.typeInPieces(act.text ?? "", window: window, token: token, at: points.from, front: true, stops: stops, who: who)
                    arrived = count
                    return outcome
                default:
                    return try await self.hand(act, plan: plan, window: window, points: points, front: true, stops: stops)
                }
            }
        } else {
            // In the background a program may still take the keyboard focus,
            // at once or a moment later (a new tab's address bar, a menu).
            let earlier = front ? nil : person.focusNow()
            let started = ContinuousClock.now
            if act.verb == "type" {
                let (typed, count) = try await typeInPieces(act.text ?? "", window: window, token: token, at: points.from, front: front, stops: stops, who: who)
                outcome = typed
                arrived = count
            } else {
                outcome = try await hand(act, plan: plan, window: window, points: points, front: front, stops: stops)
            }
            if !front, outcome.effect != .refused { tookFocus = await giveFocusBack(earlier, from: window.pid, window: window.id, since: started, stops: stops) }
        }
        if act.verb == "type" {
            of = act.text?.count
            // From the pieces; nil: not known.
            arrived = outcome.effect == .confirmed ? of : outcome.effect == .refused ? (arrived ?? 0) : arrived
        }
        var result = ScreenRules.result(outcome, app: window.app, arrived: arrived, of: of)
        if plan.front { result.front = true }
        result.tookFocus = tookFocus
        return ScreenDone(result: result, unsure: outcome.effect == .unverifiable || outcome.effect == .suspectedNoop)
    }

    /// After a hand in the background: whether the program took the
    /// keyboard focus from the person, at once or a moment later. Then what
    /// they had comes to the front again, unless they clicked meanwhile.
    /// "back", "kept" (giving it back failed) or nil.
    /// `window`: the one the hand went to; nil for any of the program's,
    /// when the person was in another program.
    func giveFocusBack(_ earlier: PersonFocus?, from pid: Int32, window: Int?, since started: ContinuousClock.Instant, stops: Int) async -> String? {
        // The person was in that window, or that program, already: nothing to take.
        guard let earlier, earlier.pid != pid || (window != nil && earlier.window != nil && earlier.window != window) else { return nil }
        let took = { (now: PersonFocus?) in now.map { $0.pid == pid && (earlier.pid != pid || $0.window == window) } ?? false }
        // Theirs again: the program, and the window when it is known.
        let back = { (now: PersonFocus?) in now.map { $0.pid == earlier.pid && (earlier.window == nil || $0.window == earlier.window) } ?? false }
        var said: String?
        // At once and a moment later: some take it twice.
        for wait in [Duration.zero, ScreenRules.focusSettles] {
            if wait > .zero { try? await Task.sleep(for: wait) }
            // Agents stopped meanwhile: Cua is not started again for this.
            guard stops == self.stops, !Task.isCancelled else { return said }
            guard took(person.focusNow()) else { continue }
            // A click of the person's own since the hand: theirs.
            let since = started.duration(to: .now)
            if person.clicked() < Double(since.components.seconds) + Double(since.components.attoseconds) / 1e18 { return said }
            let halt = halted
            _ = try? await CuaDriver.$halt.withValue(halt) { try await cua.toFront(pid: earlier.pid, window: earlier.window) }
            // Cua may refuse it, the program take it again: only the
            // person's window with the focus a moment later is back.
            try? await Task.sleep(for: ScreenRules.focusStays)
            said = back(person.focusNow()) ? "back" : "kept"
        }
        return said
    }

    /// One hand, as it is: no steps of its own.
    func hand(_ act: ScreenAct, plan: ScreenPlan, window: CuaDriver.Window, points: ScreenPoints, front: Bool, stops: Int) async throws -> CuaDriver.Outcome {
        let cua = cua, token = plan.token
        switch act.verb {
        case "click", "double_click", "right_click":
            return try await guarded(stops) { try await cua.press(window, element: token, at: points.from, button: act.verb == "right_click" ? "right" : "left", count: act.verb == "double_click" ? 2 : 1, front: front) }
        case "set":
            guard let token else { throw DeviceFailure("bad-request", "set needs an element and a value.") }
            return try await guarded(stops) { try await cua.set(window, element: token, value: act.value ?? "") }
        case "press":
            return try await guarded(stops, letGo: !plan.modifiers.isEmpty) { try await cua.key(window, element: token, key: plan.key, modifiers: plan.modifiers, front: front) }
        case "scroll":
            return try await guarded(stops) { try await cua.scroll(window, element: token, at: points.from, direction: act.direction ?? "down", amount: min(max(act.amount ?? 3, 1), 50), front: front) }
        case "drag":
            guard let from = points.from, let to = points.to else { throw DeviceFailure("bad-request", "drag needs where it starts and where it ends.") }
            return try await guarded(stops, letGo: true) { try await cua.drag(window, from: from, to: to, modifiers: [], front: front) }
        case "menu":
            return try await guarded(stops) { try await cua.menu(window, path: act.menu ?? [], front: front) }
        default:
            throw DeviceFailure("unknown-operation", "This version of the somora app does not know the hand '\(act.verb)'.")
        }
    }

    /// Longer text goes in pieces, so that a stop holds it between two.

    /// The count is nil when it is not known: Cua says how many keys went
    /// only when it typed into an element (measured 0.79.3), and keys sent
    /// are not keys that arrived.
    func typeInPieces(_ text: String, window: CuaDriver.Window, token: CuaDriver.Token?, at point: CuaDriver.Point?, front: Bool, stops: Int, who: ScreenWho) async throws -> (CuaDriver.Outcome, Int?) {
        let cua = cua
        var arrived: Int? = 0
        var sent = 0
        var last = CuaDriver.Outcome(effect: .refused, code: "refused")
        var rest = Substring(text)
        var first = true
        while !rest.isEmpty {
            let part = String(rest.prefix(Self.piece))
            // After the first piece the field has the focus; the element is not needed again.
            let isFirst = first
            let outcome = try await guarded(stops) { try await cua.type(window, element: isFirst ? token : nil, at: isFirst ? point : nil, text: part, front: front) }
            let ended = ContinuousClock.now
            if outcome.effect == .refused {
                // Pieces went before: sent, as far as they got.
                return (first ? outcome : CuaDriver.Outcome(effect: .partial, code: outcome.code, isFront: front), arrived)
            }
            if outcome.effect == .confirmed {
                arrived? += part.count
            } else if let delivered = outcome.delivered, let known = arrived {
                arrived = known + delivered
            } else {
                arrived = nil
            }
            sent += part.count
            last = outcome
            rest = rest.dropFirst(part.count)
            first = false
            // Cua failed under it: the next piece would go elsewhere.
            if outcome.code == "failed", !rest.isEmpty { return (CuaDriver.Outcome(effect: .partial, code: "failed", isFront: front), arrived) }
            if !rest.isEmpty {
                do {
                    try await validate(stops)
                    try holds(who)
                    // In front, keys typed by the person would land in the text.
                    if front { try personStill(since: ended) }
                } catch { throw DeviceFailure("cut-short", arrived.map { "\($0) of \(text.count) characters arrived." } ?? "\(sent) of \(text.count) characters were sent.") }
            }
        }
        if text.count > Self.piece, last.effect == .confirmed, (arrived ?? 0) < text.count { last.effect = .partial }
        return (last, arrived)
    }


    // MARK: In front

    /// The window comes forward for the work and the program that was in
    /// front goes back after it, unless the person chose another meanwhile.
    func inFront(_ window: CuaDriver.Window, stops: Int, _ work: (ContinuousClock.Instant) async throws -> CuaDriver.Outcome) async throws -> CuaDriver.Outcome {
        let cua = cua
        let earlier = person.front()
        let raised = try await guarded(stops) { try await cua.toFront(window) }
        guard raised.effect != .refused, raised.code != "failed" else { return raised }
        let settled = ContinuousClock.now
        let halt = halted
        // Back, before the next hand: unless the person chose another
        // meanwhile. After a stop it does not start Cua again for it.
        let giveBack = {
            if let earlier, earlier != window.pid, self.person.front() == window.pid {
                _ = try? await CuaDriver.$halt.withValue(halt) { try await cua.toFront(pid: earlier) }
            }
        }
        do {
            try personStill(since: settled)
            let outcome = try await work(settled)
            await giveBack()
            return outcome
        } catch {
            await giveBack()
            throw error
        }
    }

    /// The person touched nothing since then; else the hand stops there.
    func personStill(since: ContinuousClock.Instant) throws {
        let quietFor = person.idle()
        let since = Double((ContinuousClock.now - since).components.seconds) + Double((ContinuousClock.now - since).components.attoseconds) / 1e18
        // A little slack: the last own step may have ended a moment before the clock was read.
        if quietFor + 0.05 < since { throw DeviceFailure("person-stepped-in") }
    }

    /// The point is in the window, and the window is on top there.
    func onTop(_ window: CuaDriver.Window, _ point: CuaDriver.Point) throws {
        guard person.topWindow(point.x, point.y) == window.id else { throw DeviceFailure("covered", "Another window is on top there.") }
    }

    // MARK: Afterwards


    /// The window after a hand: a new look, and what differs from the one
    /// the hand was planned from.
    func afterwards(_ act: ScreenAct, window: CuaDriver.Window, before: ScreenSeen?, who: ScreenWho, stops: Int, all: [CuaDriver.Window]) async throws -> ScreenAfter {
        var after = ScreenAfter()
        guard let now = try? await step(stops, { try await cua.windows() }) else { return after }
        let known = Set(all.map(\.id))
        let opened = now.filter { $0.pid == window.pid && !known.contains($0.id) && !Self.isHidden($0) && $0.hasSize && !$0.isSystemMark }
        if !opened.isEmpty { after.opened = opened.map { ScreenWindow(id: $0.id, app: $0.app, title: $0.title, front: nil, onScreen: $0.isOnScreen) } }
        guard let still = now.first(where: { $0.id == window.id }) else {
            after.closed = true
            return after
        }
        let handsThen = hands
        let session = Self.session(who.key)
        guard var seen = try? await step(stops, { try await cua.look(still, find: before?.find, picture: act.picture, maxEdge: act.maxEdge, session: session) }) else { return after }
        // Most of it gone: a page still building after the hand (measured:
        // WebKit right after long text). Once more, a little later.
        if let earlier = before?.cua.elements, earlier.count >= 4, ScreenRules.changes(from: earlier, to: seen.elements).1 > earlier.count / 2 {
            try? await Task.sleep(for: .milliseconds(600))
            if let again = try? await step(stops, { try await cua.look(still, find: before?.find, picture: act.picture, maxEdge: act.maxEdge, session: session) }) { seen = again }
        }
        // Stopped or withdrawn meanwhile: this look is nobody's.
        if Task.isCancelled || stops != self.stops { return after }
        if CuaDriver.code(seen.degraded) == "screen_locked" { throw DeviceFailure("locked") }
        // Addresses carry over only within one run of Cua.
        let follows = before.flatMap { $0.cua.run == seen.run ? $0.look : nil }
        let count = keep(seen, of: still, for: who.key, find: before?.find, follows: follows, after: handsThen)
        after.isComplete = seen.isComplete
        after.look = count
        after.elements = seen.elements
        after.incomplete = Self.incomplete(seen)
        if let picture = seen.picture {
            after.picture = .init(width: seen.width, height: seen.height)
            after.pictureData = picture
        }
        let (changed, removed) = ScreenRules.changes(from: before?.cua.elements ?? [], to: seen.elements)
        after.changed = Array(Self.listed(changed).prefix(Self.changedShown))
        after.removed = removed
        return after
    }



    // MARK: Who uses the screen

    /// This session's turn has the screen now, or another's has and it is refused.
    func takeControl(_ who: ScreenWho) throws {
        guard let turn = who.turn, !turn.isEmpty else { throw DeviceFailure("no-turn") }
        try Task.checkCancellation()
        // Its end came first (a hand on the way overtaken by the release).
        if endedTurns.contains(turn) { throw DeviceFailure("stopped") }
        if let control, ContinuousClock.now - control.last > Self.controlLimit { setControl(nil) }
        if let control, control.who.key != who.key { throw DeviceFailure("busy", control.who.agent) }
        // The same session in a later turn: the earlier one is over.
        let changed = control?.who != who
        control = ScreenControl(who: ScreenWho(agent: who.agent, session: who.session, turn: turn), last: .now)
        if changed { onControl(who.agent) }
        guard controlEnds == nil else { return }
        // The screen is the app's and lives as long as it does. Each hand
        // moves the end; the watch sleeps until then.
        controlEnds = Task {
            while !Task.isCancelled {
                guard let left = self.controlLeft() else { return }
                try? await Task.sleep(for: left)
            }
        }
    }

    /// How long control has left; nil once it has ended, now if it just did.
    private func controlLeft() -> Duration? {
        guard let control else {
            controlEnds = nil
            return nil
        }
        let left = control.last + Self.controlLimit - ContinuousClock.now
        if left <= .zero {
            setControl(nil)
            return nil
        }
        return left
    }

    /// This session's turn still has the screen: after every wait.
    func holds(_ who: ScreenWho) throws {
        guard let control, control.who.key == who.key, control.who.turn == who.turn else { throw DeviceFailure("stopped") }
    }

    func setControl(_ next: ScreenControl?) {
        let had = control?.who.agent
        control = next
        if next == nil {
            controlEnds?.cancel()
            controlEnds = nil
        }
        if had != next?.who.agent { onControl(next?.who.agent) }
    }

    /// Only the turn that has it lets go of it.
    /// `ended`: the server says the turn is over; it takes nothing again.
    func releasing(who: ScreenWho, ended: Bool) -> Bool {
        if ended, let turn = who.turn {
            endedTurns.append(turn)
            if endedTurns.count > 64 { endedTurns.removeFirst(endedTurns.count - 64) }
        }
        guard let control, control.who.key == who.key, let turn = who.turn, control.who.turn == turn else { return false }
        setControl(nil)
        return true
    }

    // MARK: Points and looks

    /// A hand with points waits for looks of that window under way, and
    /// looks wait for it: Cua reads points in its last picture.
    func pointing(_ window: Int) async {
        let until = ContinuousClock.now + .seconds(5)
        while (lookingAt[window] ?? 0) > 0, ContinuousClock.now < until { try? await Task.sleep(for: .milliseconds(20)) }
        pointsIn.insert(window)
    }

    func pointed(_ window: Int) { pointsIn.remove(window) }


    /// A hand of this session ended: looks from before it are old for
    /// everyone else.
    func handDone(_ who: ScreenWho) {
        hands += 1
        lastHand[who.key] = hands
        control?.last = .now
    }

    // MARK: One hand at a time

    func takeHand() async {
        guard handBusy else {
            handBusy = true
            return
        }
        await withCheckedContinuation { handWaiting.append($0) }
    }

    func giveHand() {
        if handWaiting.isEmpty { handBusy = false } else { handWaiting.removeFirst().resume() }
    }

    /// Waits until the person has stopped using keyboard and mouse for a
    /// moment, or refuses.
    /// `program`: the person works in the program the hand goes to; said
    /// when they do not pause.
    func quiet(_ stops: Int, program: String? = nil) async throws {
        let start = ContinuousClock.now
        while person.idle() < Self.quietFor {
            if ContinuousClock.now - start > person.patience { throw DeviceFailure("person-busy", program ?? "") }
            try await Task.sleep(for: person.tick)
            try await validate(stops)
        }
    }


    /// A hand that a stop can end: given 300 ms to finish, then Cua is
    /// ended. `letGo`: buttons and modifier keys it may hold are let go after.
    func guarded(_ stops: Int, letGo: Bool = false, _ hand: @escaping @Sendable () async throws -> CuaDriver.Outcome) async throws -> CuaDriver.Outcome {
        try Task.checkCancellation()
        guard stops == self.stops else { throw DeviceFailure("stopped") }
        let finished = Flag()
        // A stop between here and Cua: Cua sends nothing of it (CuaDriver.call).
        let halt = halted
        // Task-locals do not cross into a detached task: carried by hand.
        let session = CuaDriver.session
        let call = Task.detached {
            defer { finished.set() }
            return try await CuaDriver.$halt.withValue(halt) { try await CuaDriver.$session.withValue(session) { try await hand() } }
        }
        let cua = cua
        let result = await withTaskCancellationHandler {
            await call.result
        } onCancel: {
            Task.detached {
                try? await Task.sleep(for: .milliseconds(300))
                if !finished.isSet { await cua.stop() }
            }
        }
        let wasStopped = Task.isCancelled || stops != self.stops
        if wasStopped {
            // Ended in the middle: what it held down must not stay down,
            // once Cua can no longer press it again.
            await cua.gone()
            person.letGo()
            throw DeviceFailure("stopped")
        }
        do { return try result.get() } catch let failure as CuaDriver.Failure {
            if letGo {
                await cua.gone()
                person.letGo()
            }
            // Cua ended or failed under it: whether it arrived is unknown.
            _ = failure
            return CuaDriver.Outcome(effect: .unverifiable, code: "failed")
        }
    }
}

/// Set once, read from anywhere.
nonisolated final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var isSet: Bool { lock.withLock { value } }
    func set() { lock.withLock { value = true } }
}

nonisolated struct ScreenPlan {
    var element: CuaDriver.Element?
    var token: CuaDriver.Token?
    var toElement: CuaDriver.Element?
    /// The window comes forward for this hand.
    var front: Bool
    /// The person must have stopped first.
    var needsQuiet: Bool
    var usesPoints: Bool
    var modifiers: [String] = []
    var key = ""
}

nonisolated struct ScreenDone {
    var result: ScreenActed
    /// Cua could not tell whether it arrived.
    var unsure: Bool
}

nonisolated struct ScreenAfter {
    var look: Int?
    var changed: [ScreenElement]?
    var removed: Int?
    var closed: Bool?
    var opened: [ScreenWindow]?
    var picture: ScreenLook.Picture?
    var pictureData: Data?
    var incomplete: String?
    var elements: [CuaDriver.Element] = []
    /// The look after it saw the whole window.
    var isComplete = false
    var hasChanged: Bool { closed == true || !(opened ?? []).isEmpty || !(changed ?? []).isEmpty || (removed ?? 0) > 0 }

    /// A dropdown's value afterwards: the same element, found again
    /// without doubt.
    func value(of element: CuaDriver.Element?, before: [CuaDriver.Element]) -> String? {
        element.flatMap { ScreenRules.same($0, from: before, in: elements) }?.value
    }

    /// An element afterwards, for what it shows: found again without
    /// doubt, or else the only one of its kind and depth at the same place
    /// and size. A text area may name itself after its text (TextEdit,
    /// measured), so its name says nothing here.
    func shown(of element: CuaDriver.Element?, before: [CuaDriver.Element]) -> CuaDriver.Element? {
        guard let element else { return nil }
        if let found = ScreenRules.same(element, from: before, in: elements) { return found }
        guard let frame = element.frame else { return nil }
        let there = elements.filter { !$0.isShown && $0.role == element.role && $0.depth == element.depth && $0.frame == frame }
        return there.count == 1 ? there[0] : nil
    }
}


/// The hands' rules that need no state.
nonisolated enum ScreenRules {
    /// "com.apple.TextEdit", not "TextEdit".
    static func isBundleName(_ app: String) -> Bool {
        app.contains(".") && !app.contains(" ") && !app.contains("/") && !app.hasSuffix(".app")
    }

    /// somora's own app, under any name it may be asked for by.
    static func isOurs(bundle: String?, name: String?) -> Bool {
        if bundle?.lowercased().hasPrefix("ai.somora.mac") == true { return true }
        guard let name else { return false }
        let base = ((name as NSString).lastPathComponent as NSString).deletingPathExtension.lowercased()
        return base == "somora" || name.hasPrefix(Bundle.main.bundleURL.path(percentEncoded: false))
    }

    /// How long a program may take to grab the focus after a hand (a new
    /// tab focuses its address bar a moment after the click).
    static let focusSettles = Duration.milliseconds(250)
    /// How long after giving the focus back it is looked at again.
    static let focusStays = Duration.milliseconds(150)

    /// Whether a value an element shows is the one given: spaces and line
    /// breaks as a look gives them, long ones cut by the look, numbers by
    /// their value.
    static func shows(_ shown: String, _ wanted: String, label: String?, number: Bool = false) -> Bool {
        let plain = { (text: String) in text.replacing(/\s+/, with: " ").trimmingCharacters(in: .whitespaces) }
        let have = plain(shown), want = plain(wanted)
        if have == want { return true }
        // A look leaves out a value that is the same as the label.
        if have.isEmpty, let label, plain(label) == want, !want.isEmpty { return true }
        // Cut by the look after 200 characters (CuaDriver.short).
        if have.count == 201, have.hasSuffix("…"), want.hasPrefix(String(have.dropLast())) { return true }
        // A slider's value: 0.5 is 0.50.
        if number, let a = Double(have), let b = Double(want) { return abs(a - b) <= 1e-9 * max(1, abs(b)) }
        return false
    }

    /// "7.12": look 7, element 12.
    static func address(_ text: String) -> (look: Int, element: Int)? {
        let parts = text.trimmingCharacters(in: CharacterSet(charactersIn: "[] ")).split(separator: ".")
        guard parts.count == 2, let look = Int(parts[0]), let element = Int(parts[1]) else { return nil }
        return (look, element)
    }

    /// "cmd+shift+s" → ("s", ["cmd", "shift"]).
    static func keys(_ text: String) -> (String, [String])? {
        let names = ["cmd": "cmd", "command": "cmd", "shift": "shift", "option": "option", "alt": "option", "opt": "option", "ctrl": "ctrl", "control": "ctrl", "fn": "fn"]
        let parts = text.lowercased().split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) }
        guard let key = parts.last, !key.isEmpty, names[key] == nil else { return nil }
        var modifiers: [String] = []
        for part in parts.dropLast() {
            guard let name = names[part] else { return nil }
            if !modifiers.contains(name) { modifiers.append(name) }
        }
        return (key, modifiers)
    }

    /// Cua's outcome as agents read it.
    static func result(_ outcome: CuaDriver.Outcome, app: String, arrived: Int?, of: Int?) -> ScreenActed {
        var result = ScreenActed(outcome: "sent", front: outcome.isFront, app: app)
        switch outcome.effect {
        case .confirmed: result.outcome = "done"
        case .refused:
            result.outcome = "refused"
            result.why = outcome.code
        case .partial, .unverifiable, .suspectedNoop:
            result.outcome = "sent"
            result.why = outcome.code
        }
        if let of {
            result.of = of
            result.arrived = arrived
        }
        if outcome.committed == "not_committed" || outcome.committed == "unproven", result.outcome != "refused" { result.unfinished = true }
        return result
    }

    /// The element of one look in another: alike in kind, name and depth,
    /// at the same place among those alike. Nil when that is in doubt.
    static func same(_ element: CuaDriver.Element, from earlier: [CuaDriver.Element], in later: [CuaDriver.Element]) -> CuaDriver.Element? {
        let key = sameKey(element)
        let alike = earlier.filter { !$0.isShown && sameKey($0) == key }
        let there = later.filter { !$0.isShown && sameKey($0) == key }
        guard alike.count == there.count, let place = alike.firstIndex(where: { $0.index == element.index }) else { return nil }
        return there[place]
    }

    /// Emoji, which some programs take only in front.
    static func hasEmoji(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.properties.isEmojiPresentation || $0.properties.isEmoji && $0.value > 0x2000 }
    }

    /// Why the look after a hand could not be had.
    static let afterwardsWhy = ["locked": "the Mac was locked", "no-rights": "a macOS right was taken away", "stopped": "agents were stopped", "macos-asks": "macOS asks the person something"]

    /// Kind, name and depth: what makes two elements of two looks the same.
    static func sameKey(_ e: CuaDriver.Element) -> String { "\(e.isShown ? "t" : "e")\u{1}\(e.role)\u{1}\(e.label ?? "")\u{1}\(e.depth)" }

    /// What is new or different, and how many are gone. Elements are the
    /// same when kind, name and depth match, in their order.
    static func changes(from earlier: [CuaDriver.Element], to later: [CuaDriver.Element]) -> ([CuaDriver.Element], Int) {
        let key = sameKey
        var waiting: [String: [CuaDriver.Element]] = [:]
        for e in earlier { waiting[key(e), default: []].append(e) }
        var changed: [CuaDriver.Element] = []
        for e in later {
            let k = key(e)
            if var same = waiting[k], !same.isEmpty {
                let was = same.removeFirst()
                waiting[k] = same
                if was.value != e.value || was.isEnabled != e.isEnabled { changed.append(e) }
            } else {
                changed.append(e)
            }
        }
        return (changed, waiting.values.reduce(0) { $0 + $1.count })
    }
}

/// Points of a hand: in pixels of Cua's picture, and on the screen.
nonisolated struct ScreenPoints {
    var from: CuaDriver.Point?
    var to: CuaDriver.Point?
    var fromOnScreen: CuaDriver.Point?
    var toOnScreen: CuaDriver.Point?
}
