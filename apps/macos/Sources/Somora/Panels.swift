import AppKit
import SwiftUI

/// In place of a page that cannot be loaded.
struct OfflineView: View {
    let server: URL
    let problem: String
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "bolt.horizontal.circle").font(.system(size: 34)).foregroundStyle(.secondary)
            Text("somora does not answer").font(.headline)
            Text(server.absoluteString).font(.callout.monospaced()).foregroundStyle(.secondary)
            Text(problem).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button("Try again", action: retry).keyboardShortcut(.defaultAction).padding(.top, 6)
        }
        .padding(30)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
    }
}

/// Asks for the server and its key.
struct ConnectView: View {
    @State var address: String
    @State var key = ""
    @State var problem: String?
    @State private var isBusy = false
    @State private var isInstalling = false
    /// Returns what went wrong, or nil.
    let connect: (URL, String) async -> String?
    /// Installs somora on this Mac and connects to it; what went wrong, or nil.
    let install: () async -> String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Connect to somora").font(.title2.bold())
            Text("On the server, **somora key** shows the key. The link from **somora key link** can be pasted as the address; it carries the key.")
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Form {
                TextField("Address", text: $address, prompt: Text(verbatim: "http://somora.example:18737"))
                SecureField("Key", text: $key)
            }
            if let problem { Text(problem).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
            HStack {
                Spacer()
                if isBusy { ProgressView().controlSize(.small) }
                Button("Connect", action: submit).keyboardShortcut(.defaultAction).disabled(isBusy || isInstalling || ServerAddress(address) == nil)
            }
            Divider()
            if isInstalling {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("The installer runs in Terminal. This window connects as soon as somora runs on this Mac. Should the setup assistant end without starting it (no model chosen yet), run **somora setup** in Terminal again.")
                        .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            } else {
                HStack {
                    Text("No somora server yet?").foregroundStyle(.secondary)
                    Button("Install somora on this Mac…", action: installHere).disabled(isBusy)
                }
            }
        }
        .padding(24)
        .frame(width: 440)
        .onChange(of: address) { before, now in
            // Pasted, not typed: a key half typed is no key.
            if now.count > before.count + 1 { takeKeyFromLink() }
        }
    }

    private func installHere() {
        isInstalling = true
        problem = nil
        Task {
            problem = await install()
            isInstalling = false
        }
    }

    private func takeKeyFromLink() {
        guard let link = ServerAddress(address), let given = link.key else { return }
        address = link.url.absoluteString
        key = given
    }

    private func submit() {
        takeKeyFromLink()
        guard let server = ServerAddress(address)?.url else { return }
        isBusy = true
        Task {
            problem = await connect(server, key.trimmingCharacters(in: .whitespacesAndNewlines))
            isBusy = false
        }
    }
}

enum NewSession {
    /// Asks for an agent and a name.
    static func ask(agents: [AgentInfo], preselected: String?) -> (agent: String, name: String)? {
        let alert = NSAlert()
        alert.messageText = "New session"
        alert.informativeText = "Letters, digits, - and _."
        let choice = NSPopUpButton()
        choice.addItems(withTitles: agents.map(\.name))
        if let preselected { choice.selectItem(withTitle: preselected) }
        let name = NSTextField(string: "")
        name.placeholderString = "Name"
        let stack = NSStackView(views: [choice, name])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.frame = NSRect(x: 0, y: 0, width: 260, height: 58)
        for view in [choice, name] { view.widthAnchor.constraint(equalToConstant: 260).isActive = true }
        alert.accessoryView = stack
        alert.addButton(withTitle: "Create")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = name
        guard alert.runModal() == .alertFirstButtonReturn, let agent = choice.titleOfSelectedItem else { return nil }
        // A space is what people type between words.
        let slug = name.stringValue.trimmingCharacters(in: .whitespaces).replacing(/\s+/, with: "-")
        return slug.isEmpty ? nil : (agent, slug)
    }
}
