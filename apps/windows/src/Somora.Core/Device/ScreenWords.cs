using System.Globalization;

namespace Somora.Core;

/// <summary>How the log on this machine names what agents do on the screen. Here
/// already, because a refused request is written down as well.</summary>
public static class ScreenWords
{
    /// <summary>What a hand did, for the log: never what was typed or chosen.</summary>
    public static string Deed(DeviceRequest request)
    {
        switch (request.Verb ?? "")
        {
            case "click": return "clicked";
            case "double_click": return "double-clicked";
            case "right_click": return "right-clicked";
            case "type":
                var count = new StringInfo(request.Text ?? "").LengthInTextElements;
                return $"typed {count} character{(count == 1 ? "" : "s")}";
            case "set": return "set a value";
            case "select": return "chose in a dropdown";
            case "press": return $"pressed {request.Keys ?? "a key"}";
            case "scroll": return $"scrolled {request.Direction}";
            case "drag": return "dragged";
            case "menu": return "chose from the menu";
            default: return request.Verb ?? "acted";
        }
    }

    /// <summary>Why a hand was refused or cut short.</summary>
    public static readonly IReadOnlyDictionary<string, string> Why = new Dictionary<string, string>
    {
        ["needs-front"] = "needs the window in front",
        ["person-busy"] = "you were using the Mac",
        ["no-focus"] = "the field took no focus",
        ["no-menu-item"] = "no such menu item",
        ["stale"] = "from an earlier look",
        ["locked"] = "locked",
        ["not-here"] = "not done this way here",
        ["failed"] = "Cua failed",
        ["refused"] = "refused",
    };

    /// <summary>Failures before anything was sent.</summary>
    public static readonly IReadOnlyDictionary<string, string> Failures = new Dictionary<string, string>
    {
        ["busy"] = "refused: another agent uses the screen",
        ["no-turn"] = "refused: no turn runs",
        ["stale"] = "refused: from an earlier look",
        ["no-look"] = "refused: not looked at yet",
        ["no-element"] = "refused: no such element",
        ["person-busy"] = "refused: you were using the Mac",
        ["person-stepped-in"] = "stopped: you stepped in",
        ["cut-short"] = "stopped part way",
        ["outside"] = "refused: outside the window",
        ["covered"] = "refused: another window was on top",
        ["not-here"] = "refused: not done this way here",
        ["no-app"] = "refused: no program for it",
    };
}
