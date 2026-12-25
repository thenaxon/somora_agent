using System.Diagnostics;
using Somora.Core;

namespace Somora.App;

/// <summary>What is started to show a terminal.</summary>
internal static class TerminalCommand
{
    /// <summary>The helper lies beside Somora.exe; the build puts it there.</summary>
    public static string Helper { get; } = Path.Combine(AppContext.BaseDirectory, "somora-terminal.exe");

    /// <summary>The ways to try, best first: a new tab of Windows Terminal, then a console
    /// window of its own.</summary>
    /// <param name="file">Holds a <see cref="TerminalHandover"/>.</param>
    /// <param name="terminals">Where wt.exe may be.</param>
    public static IEnumerable<ProcessStartInfo> Ways(string helper, string file, IEnumerable<string> terminals)
    {
        // 0: the window used last, or a new one when there is none.
        foreach (var terminal in terminals) yield return Start(terminal, "-w", "0", "new-tab", Escaped(helper), Escaped(file));
        yield return Start(helper, file, TerminalHandover.OwnWindow);
    }

    /// <summary>Where Windows puts wt.exe for the person, then what is in the PATH. Never a
    /// bare name: Windows would look in the current folder too.</summary>
    /// <param name="exists">Not asked about the first: it is a link of a kind of its own,
    /// and only starting it shows whether it leads somewhere.</param>
    public static IEnumerable<string> WindowsTerminals(string localData, string? path, Func<string, bool> exists)
    {
        var usual = $@"{localData}\Microsoft\WindowsApps\wt.exe";
        yield return usual;
        foreach (var folder in (path ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var found = $@"{folder.Trim('"').TrimEnd('\\')}\wt.exe";
            if (found.Length > 2 && found[1] == ':' && !found.Equals(usual, StringComparison.OrdinalIgnoreCase) && exists(found)) yield return found;
        }
    }

    /// <summary>Windows Terminal takes a semicolon for the end of a command, also in quotes.</summary>
    private static string Escaped(string argument) => argument.Replace(";", @"\;", StringComparison.Ordinal);

    private static ProcessStartInfo Start(string program, params string[] arguments) => new(program, arguments)
    {
        UseShellExecute = false,
        // Else the app's folder could not be removed while a terminal is open.
        WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
    };
}
