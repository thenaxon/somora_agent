import AppKit

/// "Install somora on this Mac": the official installer, in Terminal,
/// because it asks questions on the way (Homebrew may want the Mac's
/// password, the setup assistant asks for models and logins). The app
/// waits for the server on this Mac and signs in with its key file, so
/// nothing has to be typed over.
@MainActor
enum InstallHere {
    static let command = "curl -fsSL https://somora.ai/install.sh | bash"
    static let local = URL(string: "http://127.0.0.1:\(ServerAddress.defaultPort)")!

    /// Asks first; true when the installer is running in Terminal.
    static func start() async -> Bool {
        let alert = NSAlert()
        alert.messageText = "Install somora on this Mac?"
        alert.informativeText = """
            Terminal opens and runs the official installer:

            \(command)

            It installs what is missing (tmux, ripgrep, git with Homebrew, Node.js), then somora itself, about 1.4 GB, and a background service that starts when you log in. Homebrew may ask for your Mac's password. At the end a setup assistant asks which models to use.

            This window connects by itself as soon as somora runs.
            """
        alert.addButton(withTitle: "Open Terminal")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return false }
        do {
            let folder = URL.temporaryDirectory
            let file = folder.appending(path: "somora-install-\(UUID().uuidString.prefix(8)).command")
            // A `.command` file needs no Automation permission. It removes itself first.
            try "#!/bin/zsh\nrm -f -- \"$0\"\n\(command)\n".write(to: file, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path(percentEncoded: false))
            let terminal = URL(filePath: "/System/Applications/Utilities/Terminal.app")
            _ = try await NSWorkspace.shared.open([file], withApplicationAt: terminal, configuration: .init())
            return true
        } catch {
            log.error("installer did not open: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    /// The key of somora on this Mac, once the installer has made it.
    static var localKey: String? {
        let file = URL.homeDirectory.appending(path: ".somora/server.key")
        guard let text = try? String(contentsOf: file, encoding: .utf8) else { return nil }
        let key = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return key.isEmpty ? nil : key
    }

    /// Waits until somora answers on this Mac and its key is there; nil
    /// when the task is cancelled (the window was closed).
    static func waitForServer() async -> (URL, String)? {
        while !Task.isCancelled {
            if let key = localKey,
               let probe = try? await URLSession.shared.data(from: local.appending(path: "auth/status")),
               (probe.1 as? HTTPURLResponse)?.statusCode == 200 {
                return (local, key)
            }
            try? await Task.sleep(for: .seconds(3))
        }
        return nil
    }

    // MARK: Remove

    /// The LaunchAgent the installer (`somora init`) wrote: somora is set up on this Mac.
    static let service = URL.homeDirectory.appending(path: "Library/LaunchAgents/ai.somora.server.plist")
    static var isInstalled: Bool { FileManager.default.fileExists(atPath: service.path(percentEncoded: false)) }

    /// "Remove somora from this Mac": the server stops and no longer starts at login (its
    /// LaunchAgent goes; `somora init` writes it again). Its files stay, the agents' data
    /// among them: deleting them is the person's step. Returns what went wrong, or nil.
    static func remove() async -> String? {
        let job = "gui/\(getuid())/ai.somora.server"
        if launchctl(["print", job]) == 0 {
            _ = launchctl(["bootout", job])
            // bootout returns before the job is gone.
            for _ in 0..<40 where launchctl(["print", job]) == 0 { try? await Task.sleep(for: .milliseconds(250)) }
            if launchctl(["print", job]) == 0 { return "The server did not stop. Try somora server stop in Terminal." }
        }
        do { try FileManager.default.removeItem(at: service) } catch { return "The server stopped, but its LaunchAgent stays: \(error.localizedDescription)" }
        return nil
    }

    private static func launchctl(_ arguments: [String]) -> Int32 {
        let process = Process()
        process.executableURL = URL(filePath: "/bin/launchctl")
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return -1 }
        process.waitUntilExit()
        return process.terminationStatus
    }

    /// Asks first, and says what went wrong.
    static func confirmAndRemove() async {
        let alert = NSAlert()
        alert.messageText = "Remove somora from this Mac?"
        alert.informativeText = """
            The somora server on this Mac stops and no longer starts when you log in. Its files stay, with your agents' memory and sessions: Install somora on this Mac… brings it back as it was.

            To delete everything, remove ~/.somora and run npm uninstall -g somora in Terminal afterwards. That cannot be undone.
            """
        alert.addButton(withTitle: "Remove")
        alert.addButton(withTitle: "Cancel")
        NSApp.activate()
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        guard let problem = await remove() else { return }
        log.error("not removed: \(problem, privacy: .public)")
        let failed = NSAlert()
        failed.messageText = "somora was not removed"
        failed.informativeText = problem
        failed.runModal()
    }
}
