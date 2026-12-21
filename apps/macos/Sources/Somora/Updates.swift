import AppKit
import Sparkle

/// New versions through Sparkle. The feed is on somora.ai, the files on
/// GitHub; every update must carry the signature of SUPublicEDKey and the
/// same Developer ID. Sparkle asks the person once whether to look by
/// itself (daily); "Check for Updates…" looks now. The request names the
/// app's version and macOS, nothing else: somora.ai counts installs by it.
/// A debug build never looks.
@MainActor
final class Updates: NSObject {
    private var controller: SPUStandardUpdaterController?

    func start() {
        #if !DEBUG
        guard Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") != nil else { return }
        let controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: nil, userDriverDelegate: nil)
        controller.updater.userAgentString = Self.userAgent
        controller.updater.sendsSystemProfile = false
        controller.startUpdater()
        self.controller = controller
        #endif
    }

    var canCheck: Bool { controller?.updater.canCheckForUpdates ?? false }

    func check() { controller?.checkForUpdates(nil) }

    /// Looks by itself once a day; the person's answer to Sparkle's first
    /// question, changed later in the app menu.
    var automatic: Bool {
        get { controller?.updater.automaticallyChecksForUpdates ?? false }
        set { controller?.updater.automaticallyChecksForUpdates = newValue }
    }

    var running: Bool { controller != nil }

    /// `somora-mac/0.12 (macOS 27.2.1; arm64)`
    static var userAgent: String {
        let app = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let os = ProcessInfo.processInfo.operatingSystemVersion
        let patch = os.patchVersion > 0 ? ".\(os.patchVersion)" : ""
        return "somora-mac/\(app) (macOS \(os.majorVersion).\(os.minorVersion)\(patch); arm64)"
    }
}
