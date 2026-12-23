import AppKit
import ServiceManagement
import SwiftUI

/// The one choice the person makes. The screen is a field of its own
/// in the file and on the line, so that older servers and apps still
/// understand the rest.
enum AgentLevel: CaseIterable {
    case nothing, files, filesAndCommands, screen

    init(_ pairing: Pairing) {
        switch pairing.allows {
        case .nothing: self = .nothing
        case .files: self = .files
        case .filesAndCommands: self = pairing.screen ? .screen : .filesAndCommands
        }
    }

    var allows: Allows {
        switch self {
        case .nothing: .nothing
        case .files: .files
        case .filesAndCommands, .screen: .filesAndCommands
        }
    }

    var title: String {
        switch self {
        case .nothing: "Nothing"
        case .files: "Files"
        case .filesAndCommands: "Files and commands"
        case .screen: "Files, commands and screen"
        }
    }

    var explanation: String {
        switch self {
        case .nothing: "Agents see this Mac but cannot do anything on it."
        case .files: "Agents read, search and write files that your user can reach."
        case .filesAndCommands: "Agents also run commands. A command can do whatever you can do in Terminal."
        case .screen: "Agents also see and use the windows of your apps. Pictures of them go to your server and to the model the agent uses."
        }
    }
}

/// Use This Mac with Agents.
struct DeviceView: View {
    let device: Device
    @State private var name = ThisMac.suggestedName(ThisMac.computerName)
    @State private var description = ""
    @State private var level = AgentLevel.nothing
    @State private var rights = ScreenRights.now
    @State private var allFiles = FileRights.fullDiskAccess
    @State private var problem: String?
    @State private var isBusy = false
    @State private var isLeaving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let pairing = device.pairing { paired(pairing) } else { unpaired }
            if !device.left.isEmpty { left }
            if let problem = problem ?? device.problem { Text(problem).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
        }
        .padding(24)
        .frame(width: 460, alignment: .leading)
        .task {
            while !Task.isCancelled {
                await device.lookForLeft()
                rights = ScreenRights.now
                allFiles = FileRights.fullDiskAccess
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    /// What agents started and nobody waits for. It is not touched by a
    /// pause, so this is the place to see and end it.
    private var left: some View {
        VStack(alignment: .leading, spacing: 8) {
            Divider()
            Text("Running in the background").font(.headline)
            Text("Started by agents. This goes on while access is paused and after the app has quit.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            ScrollView {
                VStack(spacing: 6) {
                    ForEach(device.left.jobs, id: \.id) { job in
                        row(job.command, "\(job.agent), since \(job.started.formatted(date: Calendar.current.isDateInToday(job.started) ? .omitted : .abbreviated, time: .shortened))", "gearshape") { await device.end(job) }
                    }
                    ForEach(device.left.sessions) { session in
                        row(session.name, "\(session.agent), tmux session", "terminal") { await device.end(session) }
                    }
                }
            }
            .frame(height: min(200, CGFloat(device.left.jobs.count + device.left.sessions.count) * 42))
        }
    }

    private func row(_ what: String, _ who: String, _ symbol: String, _ end: @escaping () async -> Void) -> some View {
        HStack {
            Image(systemName: symbol).foregroundStyle(.secondary).frame(width: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(what.split(whereSeparator: \.isNewline).first.map(String.init) ?? what).font(.callout.monospaced()).lineLimit(1).truncationMode(.middle).help(what)
                Text(who).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Button("Stop") { Task { await end() } }.controlSize(.small).accessibilityLabel("Stop \(what)")
        }
        .frame(height: 36)
    }

    @ViewBuilder private var unpaired: some View {
        Text("Use This Mac with Agents").font(.title2.bold())
        Text("Your agents on **\(device.server.host() ?? "")** can then work on this Mac while the app is open. It holds for all of them, until you change it here.")
            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        Form {
            TextField("Name", text: $name)
            TextField("Description", text: $description, prompt: Text("What agents should know about it"))
        }
        levels($level)
        if level == .screen { screenRights(level) }
        if level != .nothing { fileRights }
        HStack {
            Spacer()
            if isBusy { ProgressView().controlSize(.small) }
            Button("Use This Mac", action: pair).keyboardShortcut(.defaultAction).disabled(isBusy || !ThisMac.isName(name))
        }
    }

    @ViewBuilder private func paired(_ pairing: Pairing) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text("Agents know this Mac as **\(pairing.name)**").font(.title3)
            Spacer()
        }
        Label(state(pairing), systemImage: device.status == .connected && !pairing.isPaused ? "checkmark.circle.fill" : "pause.circle")
            .foregroundStyle(device.status == .connected && !pairing.isPaused ? AnyShapeStyle(.green) : AnyShapeStyle(.secondary))
            .fixedSize(horizontal: false, vertical: true)
        levels(Binding(get: { AgentLevel(pairing) }, set: { device.set(allows: $0.allows, screen: $0 == .screen) }))
        screenRights(AgentLevel(pairing))
        if AgentLevel(pairing) != .nothing { fileRights }
        HStack {
            Button(pairing.isPaused ? "Allow Agent Access Again" : "Pause Agent Access") { device.set(isPaused: !pairing.isPaused) }
            Spacer()
            Button("Stop Using This Mac…", role: .destructive) { isLeaving = true }.disabled(isBusy)
        }
        .confirmationDialog("Stop using this Mac with agents?", isPresented: $isLeaving) {
            Button("Stop Using This Mac", role: .destructive, action: leave)
        } message: {
            Text("Running commands end and \(device.server.host() ?? "the server") forgets this Mac. Files and what runs in the background stay as they are. You can set it up again at any time.")
        }
    }

    private func levels(_ choice: Binding<AgentLevel>) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Agents may use").font(.headline)
            Picker("Agents may use", selection: Binding(get: { choice.wrappedValue }, set: { level in
                // macOS asks once for each right; later only System Settings changes it.
                if level == .screen { ScreenRights.ask() }
                choice.wrappedValue = level
            })) {
                ForEach(AgentLevel.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .pickerStyle(.radioGroup).labelsHidden()
            // Always the same height, or the choices would move under the pointer.
            Text(choice.wrappedValue.explanation).font(.callout).foregroundStyle(.secondary).lineLimit(3, reservesSpace: true)
        }
    }

    /// What macOS has given for the screen. On a lower level: that it
    /// keeps it, and what that means.
    @ViewBuilder private func screenRights(_ level: AgentLevel) -> some View {
        if level == .screen {
            VStack(alignment: .leading, spacing: 6) {
                right("Accessibility", rights.accessibility, ScreenRights.accessibilitySettings)
                right("Screen Recording", rights.screenRecording, ScreenRights.screenRecordingSettings)
                if !rights.screenRecording {
                    // macOS 27.2 asks, but does not list the app (measured 2026-12-21).
                    Text("If somora is not in the Screen Recording list, click + below the list and choose somora in Applications. Then quit and reopen somora.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                Text("Commands that agents run here can use these rights as well.").font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Text("⌃⌥⌘. (Control-Option-Command-Period) pauses agents at once, whatever program is in front.").font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        } else if rights.accessibility || rights.screenRecording {
            HStack(alignment: .firstTextBaseline) {
                Text("macOS keeps somora's rights to see and use the screen, and commands that agents run here can still use them.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Button("Open Settings") { NSWorkspace.shared.open(rights.accessibility ? ScreenRights.accessibilitySettings : ScreenRights.screenRecordingSettings) }.controlSize(.small)
            }
        }
    }

    /// Full Disk Access: optional, so not a warning when it is missing.
    private var fileRights: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label(allFiles ? "Full Disk Access: allowed" : "Full Disk Access: not given (optional)", systemImage: allFiles ? "checkmark.circle.fill" : "folder.badge.questionmark")
                    .foregroundStyle(allFiles ? AnyShapeStyle(.green) : AnyShapeStyle(.secondary))
                Spacer()
                if !allFiles { Button("Open Settings") { NSWorkspace.shared.open(FileRights.settings) }.controlSize(.small) }
            }
            if !allFiles {
                Text("Without it, macOS asks once for each protected place an agent opens, such as Desktop, Documents, Downloads or another drive, and some places, such as Mail and Safari's data, stay closed. In Settings, turn on somora under Full Disk Access.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Files and commands of agents reach every place on this Mac that your user account can open.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func right(_ name: String, _ isGiven: Bool, _ settings: URL) -> some View {
        HStack {
            Label(isGiven ? "\(name): allowed" : "\(name): missing", systemImage: isGiven ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                .foregroundStyle(isGiven ? AnyShapeStyle(.green) : AnyShapeStyle(.orange))
            Spacer()
            if !isGiven { Button("Open Settings") { NSWorkspace.shared.open(settings) }.controlSize(.small) }
        }
    }

    private func state(_ pairing: Pairing) -> String {
        switch device.status {
        case _ where pairing.isPaused: "Agent access is paused"
        case .connected: "Connected to \(device.server.host() ?? "the server")"
        case .connecting: "Connecting…"
        case .waiting(let reason): "Not connected. \(reason)"
        case .removed: "The server no longer knows this Mac. Stop using it here, then set it up again."
        }
    }

    private func pair() {
        isBusy = true
        problem = nil
        Task {
            do throws(Device.Refusal) { try await device.pair(name: name, allows: level.allows, screen: level == .screen, description: description.trimmingCharacters(in: .whitespacesAndNewlines)) } catch {
                problem = error.text
                if let other = error.suggestedName {
                    name = other
                    problem = "\(error.text) \"\(other)\" is free."
                }
            }
            isBusy = false
        }
    }

    private func leave() {
        isBusy = true
        Task {
            problem = await device.unpair()
            isBusy = false
        }
    }
}

/// What agents did on this Mac.
struct ActivityView: View {
    let device: Device
    @State private var lines: [DeviceLog.Line] = []

    var body: some View {
        VStack(spacing: 0) {
            if lines.isEmpty {
                ContentUnavailableView("Nothing yet", systemImage: "list.bullet.rectangle", description: Text("What agents do on this Mac is written down here: who, when, which command or file, and how it ended."))
            } else {
                Table(lines) {
                    TableColumn("Time", value: \.time).width(min: 130, ideal: 140, max: 160)
                    TableColumn("Agent", value: \.who).width(min: 70, ideal: 110)
                    TableColumn("Action") { Text($0.kind.replacing("-", with: " ")) }.width(min: 50, ideal: 70, max: 90)
                    TableColumn("Command or file") { Text($0.what).font(.callout.monospaced()).help($0.what) }.width(min: 160, ideal: 360)
                    TableColumn("Result") { Text($0.outcome).help($0.outcome) }.width(min: 80, ideal: 130)
                }
            }
            Divider()
            HStack {
                Text("Contents of files and output of commands are not kept.").font(.callout).foregroundStyle(.secondary)
                Spacer()
                Button("Show in Finder") {
                    let file = device.log.file()
                    if FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) { NSWorkspace.shared.activateFileViewerSelecting([file]) }
                }
                .disabled(lines.isEmpty)
            }
            .padding(10)
        }
        .frame(minWidth: 620, minHeight: 320)
        .task(id: device.logged) { lines = device.log.latest() }
    }
}

/// The app's own small windows, each open once.
final class NativeWindows {
    private var open: [String: NSWindow] = [:]

    func show(_ title: String, resizable: Bool = false, _ view: some View) {
        if let window = open[title], window.isVisible {
            NSApp.activate()
            window.makeKeyAndOrderFront(nil)
            return
        }
        let content = NSHostingController(rootView: view)
        let window = NSWindow(contentViewController: content)
        window.styleMask = resizable ? [.titled, .closable, .resizable, .miniaturizable] : [.titled, .closable]
        window.title = title
        window.isReleasedWhenClosed = false
        if resizable { window.setContentSize(NSSize(width: 900, height: 460)) } else { content.sizingOptions = .preferredContentSize }
        window.center()
        open[title] = window
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    /// They show one server's state; another one is chosen now.
    func closeAll() {
        for window in open.values { window.close() }
        open = [:]
    }
}

enum OpenAtLogin {
    static var isOn: Bool { SMAppService.mainApp.status == .enabled }

    static func toggle() {
        do {
            if isOn { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
            // macOS wants the person to agree in System Settings.
            if SMAppService.mainApp.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
        } catch {
            let alert = NSAlert()
            alert.messageText = "Open at Login could not be changed."
            alert.informativeText = error.localizedDescription
            alert.runModal()
        }
    }
}
