// Shows a terminal of the somora server, or one on this PC itself, in
// the terminal it runs in.
// Started by the app, which names a file with its pipe and a ticket.
// Also what the app needs a process of its own for (HelperCommand).

using System.ComponentModel;
using System.Runtime.InteropServices;
using Somora.Core;
using Somora.Core.Platform;

namespace Somora.Terminal;

internal static class Program
{
    private static async Task<int> Main(string[] arguments)
    {
        switch (arguments)
        {
            case [HelperCommand.Background, var exitFile, var program, .. var rest]: return Background.Run(exitFile, program, rest);
            case [HelperCommand.Interrupt, var process]: return OperatingSystem.IsWindows() && uint.TryParse(process, out var id) ? Background.Interrupt(id) : 1;
            case [HelperCommand.Install, var from, var to, var process, var report, .. var program]: return Installing.Run(from, to, int.TryParse(process, out var app) ? app : 0, report, program.FirstOrDefault());
        }
        var isOwnWindow = arguments.Contains(TerminalHandover.OwnWindow);
        var (code, problem) = await Run(arguments.FirstOrDefault(a => a != TerminalHandover.OwnWindow), isOwnWindow);
        if (problem.Length == 0) return code;
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        Console.WriteLine($"somora: {problem}");
        if (isOwnWindow) WaitForKey();
        return code;
    }

    /// <returns>The exit code, and what the person should read.</returns>
    public static async Task<(int Code, string Problem)> Run(string? file, bool isOwnWindow)
    {
        if (file is null || await Handover.Ask(file) is not { } access) return (1, "this terminal could not be opened. Open it again from the somora app.");
        if (!OperatingSystem.IsWindows()) return (1, "this terminal only runs on Windows.");
        // A tmux session is never on this PC: Windows has none.
        if (access.IsHere == true && access.Tmux is null) return LocalShell.Run(access.Title);
        try
        {
            var remote = new RemoteTerminal(access, new WindowsConsole(canGrow: isOwnWindow));
            using var closed = PosixSignalRegistration.Create(PosixSignal.SIGHUP, End);
            using var ended = PosixSignalRegistration.Create(PosixSignal.SIGTERM, End);
            // Control-Break comes as a signal even now, and would end this one.
            using var broken = PosixSignalRegistration.Create(PosixSignal.SIGQUIT, signal => signal.Cancel = true);
            var text = await remote.Run();
            return (text.Length == 0 ? 0 : 1, text);

            void End(PosixSignalContext signal)
            {
                signal.Cancel = true;
                remote.Stop();
            }
        }
        catch (Win32Exception e) { return (1, $"this terminal could not be opened: {e.Message}"); }
    }

    /// <summary>The window closes with this process, and nobody could read what it says.</summary>
    private static void WaitForKey()
    {
        if (Console.IsInputRedirected) return;
        Console.WriteLine("Press any key to close this window.");
        while (Console.KeyAvailable) Console.ReadKey(intercept: true);
        Console.ReadKey(intercept: true);
    }
}
