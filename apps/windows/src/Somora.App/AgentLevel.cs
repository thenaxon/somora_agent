using Somora.Core;

namespace Somora.App;

/// <summary>The one choice the person makes. A level for the screen comes with phase 7;
/// until then nothing here can give it.</summary>
internal static class AgentLevel
{
    public static readonly IReadOnlyList<Allows> All = [Allows.Nothing, Allows.Files, Allows.FilesAndCommands];

    public static string Title(Allows level) => level switch
    {
        Allows.Files => "Files",
        Allows.FilesAndCommands => "Files and commands",
        _ => "Nothing",
    };

    public static string Explanation(Allows level) => level switch
    {
        Allows.Files => "Agents read, search and write files that your user can reach.",
        Allows.FilesAndCommands => "Agents also run commands. A command can do whatever you can do in Terminal.",
        _ => "Agents see this PC but cannot do anything on it.",
    };
}
