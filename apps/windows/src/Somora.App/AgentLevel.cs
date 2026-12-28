using Somora.Core;

namespace Somora.App;

/// <summary>The one choice the person makes. The screen is a field of its own in the pairing
/// and on the line, but nothing without commands.</summary>
internal enum AgentLevel { Nothing, Files, FilesAndCommands, Screen }

internal static class AgentLevels
{
    public static readonly IReadOnlyList<AgentLevel> All = [AgentLevel.Nothing, AgentLevel.Files, AgentLevel.FilesAndCommands, AgentLevel.Screen];

    public static AgentLevel Level(this Pairing pairing) => pairing.Allows switch
    {
        Core.Allows.Files => AgentLevel.Files,
        Core.Allows.FilesAndCommands => pairing.Screen ? AgentLevel.Screen : AgentLevel.FilesAndCommands,
        _ => AgentLevel.Nothing,
    };

    public static Allows Allows(this AgentLevel level) => level switch
    {
        AgentLevel.Files => Core.Allows.Files,
        AgentLevel.FilesAndCommands or AgentLevel.Screen => Core.Allows.FilesAndCommands,
        _ => Core.Allows.Nothing,
    };

    public static string Title(this AgentLevel level) => level switch
    {
        AgentLevel.Files => "Files",
        AgentLevel.FilesAndCommands => "Files and commands",
        AgentLevel.Screen => "Files, commands and screen",
        _ => "Nothing",
    };

    public static string Explanation(this AgentLevel level) => level switch
    {
        AgentLevel.Files => "Agents read, search and write files that your user can reach.",
        AgentLevel.FilesAndCommands => "Agents also run commands. A command can do whatever you can do in PowerShell.",
        AgentLevel.Screen => "Agents also see and use the windows of your apps. Pictures of them go to your server and to the model the agent uses.",
        _ => "Agents see this PC but cannot do anything on it.",
    };
}
