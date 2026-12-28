import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

protocol WebWindowOwner: AnyObject {
    /// A page asked for something. False: it did not happen.
    func webWindow(_ window: WebWindow, asks message: PageMessage) async -> Bool
    /// A page of the same server wants a window beside this one.
    func webWindow(_ window: WebWindow, opens url: URL)
    func webWindowChanged(_ window: WebWindow)
    func webWindowClosed(_ window: WebWindow)
    func webWindowRetries(_ window: WebWindow)
    /// The person wants this chat on the desktop again.
    func webWindowGoesBack(_ window: WebWindow)
}

/// A Mac window that shows a page of the web client.
final class WebWindow: NSWindowController, NSWindowDelegate, NSMenuItemValidation {
    enum Content: Equatable {
        case desktop
        case single(SingleView)
        /// Another page of the server, such as a picture in full size.
        case page(URL)
    }

    private(set) var content: Content
    let server: URL
    private(set) var webView: WKWebView!
    private(set) var loadError: String?
    /// True once the page was asked for; false again when it failed.
    private(set) var isLoaded = false
    /// Typed before this window took over the chat; given to the page once.
    var draft: String?
    /// Over plain HTTP a store may hold only six connections, and a page
    /// keeps two to three. Windows with stores of their own do not starve
    /// each other.
    private let hasOwnStore: Bool
    private weak var coordinator: (any WebWindowOwner)?
    private var offline: NSView?
    private var observations: [NSKeyValueObservation] = []
    private var pinButton: NSButton?
    /// Where finished downloads go; until then they are in a folder of their own.
    private var downloads: [ObjectIdentifier: (temporary: URL, target: URL)] = [:]

    var view: SingleView? { if case .single(let view) = content { view } else { nil } }

    init(_ content: Content, server: URL, title: String, size: NSSize, owner: any WebWindowOwner) {
        self.content = content
        self.server = server
        coordinator = owner
        hasOwnStore = server.scheme?.lowercased() != "https" && content != .desktop
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.titlebarAppearsTransparent = true
        window.contentMinSize = NSSize(width: 360, height: 280)
        window.collectionBehavior.insert(.fullScreenPrimary)
        super.init(window: window)
        window.delegate = self
        makeWebView()
        if view != nil { addTitleButtons() }
        if content == .desktop {
            window.center()
            window.setFrameAutosaveName("desktop")
        } else {
            window.center()
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    private func makeWebView() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = hasOwnStore ? .nonPersistent() : .default()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        configuration.preferences.isElementFullscreenEnabled = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.userContentController.addScriptMessageHandler(PageMessages(window: self), contentWorld: .page, name: "somora")
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsMagnification = false
        #if DEBUG
        webView.isInspectable = true
        #endif
        // In a frame of its own: for full screen WebKit takes the page out
        // of the window and puts it back, and as the window's own content
        // view it then no longer followed the window's size.
        let frame = NSView(frame: window?.contentView?.bounds ?? .zero)
        webView.frame = frame.bounds
        webView.autoresizingMask = [.width, .height]
        frame.addSubview(webView)
        window?.contentView = frame
        window?.initialFirstResponder = webView
        observations = [
            webView.observe(\.title) { [weak self] _, _ in MainActor.assumeIsolated { self?.showTitle() } },
            webView.observe(\.underPageBackgroundColor, options: .initial) { [weak self] _, _ in MainActor.assumeIsolated { self?.matchTitleBar() } },
            // The window takes the page's look; the page itself, on Auto,
            // must go on seeing the system's.
            NSApp.observe(\.effectiveAppearance, options: .initial) { [weak self] _, _ in MainActor.assumeIsolated { self?.webView.appearance = NSApp.effectiveAppearance } },
        ]
    }

    private func showTitle() {
        guard let title = webView.title, !title.isEmpty else { return }
        window?.title = title
    }

    /// The title bar takes the page's colour, dark or light.
    private func matchTitleBar() {
        guard let color = webView.underPageBackgroundColor.usingColorSpace(.sRGB) else { return }
        let light = 0.299 * color.redComponent + 0.587 * color.greenComponent + 0.114 * color.blueComponent > 0.5
        window?.backgroundColor = color
        window?.appearance = NSAppearance(named: light ? .aqua : .darkAqua)
    }

    // MARK: Loading

    /// Loads the page, signed in with the cookie.
    func load(cookie: HTTPCookie?) async {
        if let cookie { await webView.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) }
        prepareScript()
        draft = nil
        isLoaded = true
        showOffline(nil)
        // After an update of somora a stored page would start the old client.
        webView.load(URLRequest(url: address, cachePolicy: .reloadRevalidatingCacheData))
    }

    private func prepareScript() {
        let scripts = webView.configuration.userContentController
        scripts.removeAllUserScripts()
        scripts.addUserScript(.init(source: Bridge.script(sharing: server.scheme?.lowercased() == "https" ? nil : Preferences.display, draft: draft, client: client), injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    /// This Mac's pairing, for the page shown now and after a reload.
    var client: String? {
        didSet {
            guard client != oldValue, isLoaded else { return }
            prepareScript()
            webView.callAsyncJavaScript("window.somoraMacClient = client ?? undefined", arguments: ["client": client as Any? ?? NSNull()], in: nil, in: .page)
        }
    }

    private var address: URL {
        switch content {
        case .desktop: server.appending(path: "web/")
        case .single(let view): view.url(on: server)
        case .page(let url): url
        }
    }

    /// Covers the page with what is wrong; nil takes the cover away.
    func showOffline(_ problem: String?) {
        loadError = problem
        offline?.removeFromSuperview()
        offline = nil
        guard let problem else { return }
        isLoaded = false
        let cover = NSHostingView(rootView: OfflineView(server: server, problem: problem) { [weak self] in
            guard let self else { return }
            coordinator?.webWindowRetries(self)
        })
        cover.frame = webView.bounds
        cover.autoresizingMask = [.width, .height]
        webView.addSubview(cover)
        offline = cover
    }

    /// Tells the page something (web/src/lib/mac-app.ts, MacEvent).
    func tell(_ event: [String: Any]) {
        webView.callAsyncJavaScript("window.dispatchEvent(new CustomEvent(name, { detail }))", arguments: ["name": "somora:mac", "detail": event], in: nil, in: .page)
    }

    /// Another window stored a display setting.
    func apply(preference key: String, value: String?) {
        webView.callAsyncJavaScript("window.dispatchEvent(new CustomEvent(name, { detail }))", arguments: ["name": "somora:mac-preference", "detail": ["key": key, "value": value as Any? ?? NSNull()]], in: nil, in: .page)
    }

    /// What is typed here but not sent.
    /// `blocked`: why a desktop window cannot go back now, in the page's words.
    func typedDraft() async -> (draft: String?, uploading: Bool, blocked: String?) {
        let answer = try? await webView.callAsyncJavaScript("return window.somoraMacDraft?.() ?? null", arguments: [:], in: nil, contentWorld: .page) as? [String: Any]
        let blocked = (answer?["blocked"] as? String).flatMap { $0.isEmpty ? nil : String($0.prefix(300)) }
        return (answer?["draft"] as? String, answer?["uploading"] as? Bool ?? false, blocked)
    }

    func tellPerson(_ text: String) async { _ = await ask(text, buttons: ["OK"]) }

    /// Whether a chat shows in this window right now.
    func shows(_ ref: SessionRef) async -> Bool {
        switch content {
        case .single(.chat(let agent, let session)): return agent == ref.agent && Session.isSame(session, ref.session)
        case .desktop:
            // The desktop stores its open windows as it goes. Only the
            // chat in front on it counts: one behind another window is
            // not seen, and marking it read lost a reply (2026-12-21).
            let script = "const l = JSON.parse(localStorage.getItem('somora-web-layout') || '{}'); const w = (l.windows ?? []).find((w) => w.id === l.focusedId); return w && w.kind === 'chat' && !w.minimized && w.agentName === agent ? [w.sessionId ?? 'main'] : []"
            let open = try? await webView.callAsyncJavaScript(script, arguments: ["agent": ref.agent], in: nil, contentWorld: .page) as? [String]
            return (open ?? []).contains { Session.isSame($0, ref.session) }
        default: return false
        }
    }

    func moved(to view: SingleView) {
        content = .single(view)
        coordinator?.webWindowChanged(self)
    }

    // MARK: Title bar and menu

    private func addTitleButtons() {
        func button(_ symbol: String, _ label: String, _ action: Selector) -> NSButton {
            let button = NSButton(image: NSImage(systemSymbolName: symbol, accessibilityDescription: label)!, target: self, action: action)
            button.isBordered = false
            button.toolTip = label
            button.setAccessibilityLabel(label)
            button.widthAnchor.constraint(equalToConstant: 26).isActive = true
            return button
        }
        let pin = button("pin", "Keep on Top", #selector(toggleKeepOnTop(_:)))
        pinButton = pin
        let row = NSStackView(views: [pin])
        if goesBack { row.addArrangedSubview(button("arrow.down.right.and.arrow.up.left", "Back to Desktop", #selector(backToDesktop(_:)))) }
        row.spacing = 2
        row.edgeInsets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 8)
        row.frame = NSRect(x: 0, y: 0, width: row.arrangedSubviews.count * 28 + 8, height: 28)
        let accessory = NSTitlebarAccessoryViewController()
        accessory.view = row
        accessory.layoutAttribute = .trailing
        window?.addTitlebarAccessoryViewController(accessory)
    }

    var keepsOnTop: Bool {
        get { window?.level == .floating }
        set {
            window?.level = newValue ? .floating : .normal
            pinButton?.image = NSImage(systemSymbolName: newValue ? "pin.fill" : "pin", accessibilityDescription: "Keep on Top")
            pinButton?.contentTintColor = newValue ? .controlAccentColor : nil
        }
    }

    @objc func toggleKeepOnTop(_ sender: Any?) {
        keepsOnTop.toggle()
        coordinator?.webWindowChanged(self)
    }

    /// A chat and a desktop window go back; a file has no place there.
    private var goesBack: Bool {
        switch view {
        case .chat, .panel: true
        default: false
        }
    }

    /// Closes this window; a chat or a desktop window goes on in the desktop.
    @objc func backToDesktop(_ sender: Any?) {
        coordinator?.webWindowGoesBack(self)
    }

    @objc func reloadPage(_ sender: Any?) { coordinator?.webWindowRetries(self) }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(toggleKeepOnTop(_:)):
            item.state = keepsOnTop ? .on : .off
            return view != nil
        case #selector(backToDesktop(_:)):
            return goesBack
        default: return true
        }
    }

    // MARK: Window

    func windowDidMove(_ notification: Notification) { coordinator?.webWindowChanged(self) }
    func windowDidEndLiveResize(_ notification: Notification) { coordinator?.webWindowChanged(self) }

    func windowWillClose(_ notification: Notification) {
        observations = []
        webView.stopLoading()
        webView.configuration.userContentController.removeAllScriptMessageHandlers()
        // Ends the page and its connections.
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        window?.contentView = nil
        coordinator?.webWindowClosed(self)
    }
}

/// Takes messages from the page. Held by WebKit, so it holds the window weakly.
private final class PageMessages: NSObject, WKScriptMessageHandlerWithReply {
    private weak var window: WebWindow?
    init(window: WebWindow) { self.window = window }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        // Only the server's own page, not a frame inside it.
        let origin = message.frameInfo.securityOrigin
        guard let window, message.frameInfo.isMainFrame,
              let page = URL(string: "\(origin.protocol)://\(origin.host.contains(":") ? "[\(origin.host)]" : origin.host)\(origin.port == 0 ? "" : ":\(origin.port)")"),
              ServerAddress.isSame(page, as: window.server),
              let asked = PageMessage(message.body) else { return (false, nil) }
        return (await window.handle(asked), nil)
    }
}

extension WebWindow {
    fileprivate func handle(_ message: PageMessage) async -> Bool {
        await coordinator?.webWindow(self, asks: message) ?? false
    }
}

// MARK: - Pages

extension WebWindow: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        if action.shouldPerformDownload { return .download }
        guard let url = action.request.url, action.targetFrame?.isMainFrame == true else { return .allow }
        if url.scheme == "about" || ServerAddress.isSame(url, as: server) { return .allow }
        openOutside(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        return !response.canShowMIMEType || disposition.lowercased().hasPrefix("attachment") ? .download : .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let error = error as NSError
        // A page that turned into a download, or was left for another one.
        if error.code == NSURLErrorCancelled || error.domain == "WebKitErrorDomain" { return }
        showOffline(error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

    fileprivate func openOutside(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
        NSWorkspace.shared.open(url)
    }
}

extension WebWindow: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        if ServerAddress.isSame(url, as: server) { coordinator?.webWindow(self, opens: url) } else { openOutside(url) }
        return nil
    }

    fileprivate func ask(_ text: String, buttons: [String], field: NSTextField? = nil) async -> Bool {
        let alert = NSAlert()
        alert.messageText = text
        buttons.forEach { alert.addButton(withTitle: $0) }
        if let field {
            field.frame = NSRect(x: 0, y: 0, width: 280, height: 24)
            alert.accessoryView = field
            alert.window.initialFirstResponder = field
        }
        guard let window else { return false }
        return await alert.beginSheetModal(for: window) == .alertFirstButtonReturn
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await ask(message, buttons: ["OK"])
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await ask(message, buttons: ["OK", "Cancel"])
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        let field = NSTextField(string: defaultText ?? "")
        return await ask(prompt, buttons: ["OK", "Cancel"], field: field) ? field.stringValue : nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        guard let window else { return nil }
        return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
    }

    /// macOS itself asks the person before the first use.
    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
        frame.isMainFrame && type == .microphone ? .grant : .deny
    }
}

extension WebWindow: WKDownloadDelegate {
    /// A save panel: the person says where, and the app needs no standing
    /// permission for a folder.
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        guard let window, await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return nil }
        // Not straight to its place: a file there, which the panel asked
        // about, must survive a download that breaks off.
        guard let folder = try? FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: url, create: true) else { return nil }
        let temporary = folder.appending(path: url.lastPathComponent)
        downloads[ObjectIdentifier(download)] = (temporary, url)
        return temporary
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        do {
            _ = try FileManager.default.replaceItemAt(file.target, withItemAt: file.temporary)
            try? FileManager.default.removeItem(at: file.temporary.deletingLastPathComponent())
        } catch {
            Task { await tellPerson("The file was not saved: \(error.localizedDescription)") }
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) { try? FileManager.default.removeItem(at: file.temporary.deletingLastPathComponent()) }
        if (error as NSError).code == NSURLErrorCancelled { return }
        Task { _ = await ask("The download failed: \(error.localizedDescription)", buttons: ["OK"]) }
    }
}
