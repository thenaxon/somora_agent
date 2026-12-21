import AppKit

enum MainMenu {
    /// Without an Edit menu the standard shortcuts (copy, paste, select
    /// all) do not reach a web view.
    static func make() -> NSMenu {
        func item(_ title: String, _ action: Selector, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            return item
        }
        let main = NSMenu()
        main.addItem(submenu("somora", [
            item("About somora", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
            item("Check for Updates…", #selector(AppDelegate.checkForUpdates(_:))),
            item("Check for Updates Automatically", #selector(AppDelegate.toggleAutomaticUpdates(_:))),
            .separator(),
            item("Connect to Server…", #selector(AppDelegate.connectToServer(_:))),
            item("Use This Mac with Agents…", #selector(AppDelegate.useThisMac(_:))),
            item("Agent Activity on This Mac", #selector(AppDelegate.showActivity(_:))),
            .separator(),
            item("Hide somora", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            item("Show All", #selector(NSApplication.unhideAllApplications(_:))),
            .separator(),
            item("Quit somora", #selector(NSApplication.terminate(_:)), "q"),
        ]))
        main.addItem(submenu("File", [
            item("New Session…", #selector(AppDelegate.newSession(_:)), "n"),
            .separator(),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ]))
        main.addItem(submenu("Edit", [
            item("Undo", Selector(("undo:")), "z"),
            item("Redo", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Paste and Match Style", #selector(NSTextView.pasteAsPlainText(_:)), "v", [.command, .option, .shift]),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ]))
        main.addItem(submenu("View", [
            item("Reload", #selector(WebWindow.reloadPage(_:)), "r"),
            item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
        ]))
        let window = submenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
            .separator(),
            item("Keep on Top", #selector(WebWindow.toggleKeepOnTop(_:)), "t", [.command, .control]),
            item("Back to Desktop", #selector(WebWindow.backToDesktop(_:)), "d", [.command, .shift]),
            .separator(),
            item("Desktop", #selector(AppDelegate.showDesktop(_:)), "0"),
            item("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))),
        ])
        main.addItem(window)
        NSApp.windowsMenu = window.submenu
        return main
    }

    private static func submenu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        let menu = NSMenu(title: title)
        items.forEach(menu.addItem)
        item.submenu = menu
        return item
    }
}
