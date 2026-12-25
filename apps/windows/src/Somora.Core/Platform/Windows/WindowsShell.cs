using System.Runtime.Versioning;
using System.Text;

namespace Somora.Core.Platform.Windows;

/// <summary>Windows PowerShell, which every Windows has, without the person's profile.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsShell : IShell
{
    private static string Program { get; } = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");

    public (string, IReadOnlyList<string>) Command(string command) => (Program, PowerShell.Arguments(command));
}

internal static class PowerShell
{
    /// <summary>The command stands on lines of its own, so that a comment at its end takes
    /// nothing along. Before it: UTF-8, because the server reads that and Windows would
    /// write in the code page of its language. After it: how the last thing ended, which
    /// PowerShell by itself only tells as 0 or 1.</summary>
    public static IReadOnlyList<string> Arguments(string command) => ["-NoProfile", "-Command", $$"""
        [Console]::OutputEncoding = $OutputEncoding = New-Object System.Text.UTF8Encoding $false
        {{command}}
        if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }
        """.ReplaceLineEndings("\n")];
}

/// <summary>Windows hands a program one text and not a list; this is how programs take it
/// apart again (CommandLineToArgvW).</summary>
internal static class CommandLine
{
    /// <summary>What CreateProcess takes, with the zero at the end.</summary>
    public const int Longest = 32767;

    public static string Of(string program, IEnumerable<string> arguments)
    {
        // The program's own name knows no escapes, and no path has quotes in it.
        var to = new StringBuilder($"\"{program}\"");
        foreach (var argument in arguments) Add(to.Append(' '), argument);
        return to.ToString();
    }

    private static void Add(StringBuilder to, string argument)
    {
        if (argument.Length > 0 && argument.AsSpan().IndexOfAny(" \t\n\v\"") < 0)
        {
            to.Append(argument);
            return;
        }
        to.Append('"');
        var slashes = 0;
        foreach (var sign in argument)
        {
            if (sign == '\\')
            {
                slashes++;
                continue;
            }
            // Backslashes only count as escapes before a quote.
            to.Append('\\', sign == '"' ? slashes * 2 + 1 : slashes).Append(sign);
            slashes = 0;
        }
        to.Append('\\', slashes * 2).Append('"');
    }

    /// <summary>name=value, each with a zero, in the order Windows wants, and one more zero.</summary>
    public static string Block(IReadOnlyDictionary<string, string> environment) =>
        string.Concat(environment.OrderBy(e => e.Key, StringComparer.OrdinalIgnoreCase).Select(e => $"{e.Key}={e.Value}\0")) + "\0";
}
