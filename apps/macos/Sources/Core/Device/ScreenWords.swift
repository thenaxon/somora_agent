import Foundation

/// How the log on this Mac names what agents do on the screen.
nonisolated enum ScreenWords {
    /// What a hand did, for the log: never what was typed or chosen.
    static func deed(_ request: DeviceRequest) -> String {
        switch request.verb ?? "" {
        case "click": "clicked"
        case "double_click": "double-clicked"
        case "right_click": "right-clicked"
        case "type":
            "typed \(request.text?.count ?? 0) character\(request.text?.count == 1 ? "" : "s")"
        case "set": "set a value"
        case "select": "chose in a dropdown"
        case "press": "pressed \(request.keys ?? "a key")"
        case "scroll": "scrolled \(request.direction ?? "")"
        case "drag": "dragged"
        case "menu": "chose from the menu"
        default: request.verb ?? "acted"
        }
    }

    /// Why a hand was refused or cut short.
    static let why = [
        "needs-front": "needs the window in front",
        "person-busy": "you were using the Mac",
        "no-focus": "the field took no focus",
        "no-menu-item": "no such menu item",
        "stale": "from an earlier look",
        "locked": "locked",
        "not-here": "not done this way here",
        "failed": "Cua failed",
        "refused": "refused",
    ]

    /// Failures before anything was sent.
    static let failures = [
        "busy": "refused: another agent uses the screen",
        "no-turn": "refused: no turn runs",
        "stale": "refused: from an earlier look",
        "no-look": "refused: not looked at yet",
        "no-element": "refused: no such element",
        "person-busy": "refused: you were using the Mac",
        "person-stepped-in": "stopped: you stepped in",
        "cut-short": "stopped part way",
        "outside": "refused: outside the window",
        "covered": "refused: another window was on top",
        "not-here": "refused: not done this way here",
        "no-app": "refused: no program for it",
    ]
}
