using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Somora.Core.Platform;
using Somora.Core.Platform.Windows;

namespace Somora.Terminal;

/// <summary>Around a command that runs in the background. On a Mac a shell does this and the
/// system keeps the group together; here this process does, for as long as anything the
/// command started is left. Its output goes where this one's does.</summary>
internal static class Background
{
    /// <summary>What a shell says of a command that Control-C ended.</summary>
    private const int Interrupted = 130;

    /// <param name="exitFile">Gets the exit code, in one go.</param>
    public static int Run(string exitFile, string program, IEnumerable<string> arguments)
    {
        // Meant for the command. It ends by itself, and this one after it.
        using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, signal => signal.Cancel = true);
        using var broken = PosixSignalRegistration.Create(PosixSignal.SIGQUIT, signal => signal.Cancel = true);
        using var job = OperatingSystem.IsWindows() ? Together() : null;
        int code;
        try
        {
            using var command = Process.Start(new ProcessStartInfo(program, arguments) { UseShellExecute = false }) ?? throw new InvalidOperationException("nothing was started");
            command.WaitForExit();
            code = OperatingSystem.IsWindows() && command.ExitCode == unchecked((int)Kernel.EndedByControlC) ? Interrupted : command.ExitCode;
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException or IOException)
        {
            Console.Error.WriteLine($"somora: the command could not be started: {e.Message}");
            code = 127;
        }
        var made = exitFile + ".part";
        File.WriteAllText(made, code.ToString(CultureInfo.InvariantCulture));
        File.Move(made, exitFile, overwrite: true);
        if (OperatingSystem.IsWindows() && job is not null) WaitForRest(job);
        return code;
    }

    /// <summary>A job object that this process is in, and so all it starts. Ended from outside,
    /// this process takes the rest with it.</summary>
    [SupportedOSPlatform("windows")]
    private static KernelHandle? Together()
    {
        var job = Kernel.CreateJob(0, HelperCommand.JobOf(Environment.ProcessId));
        if (!job.IsInvalid && Kernel.EndsWithItsHandle(job) && Kernel.AssignToJob(job, Kernel.GetCurrentProcess())) return job;
        Console.Error.WriteLine($"somora: what this command starts cannot be stopped with it: {Marshal.GetLastPInvokeErrorMessage()}");
        job.Dispose();
        return null;
    }

    [SupportedOSPlatform("windows")]
    private static void WaitForRest(KernelHandle job)
    {
        // This one is in it, too.
        while (Kernel.CountIn(job) > 1) Thread.Sleep(500);
    }

    /// <summary>Control-C for a process and all that share its console. This takes a process
    /// without a console of its own, which the app cannot be sure to be.</summary>
    [SupportedOSPlatform("windows")]
    public static int Interrupt(uint process)
    {
        Kernel.FreeConsole();
        if (!Kernel.AttachConsole(process)) return 1;
        unsafe { Kernel.SetConsoleCtrlHandler(null, true); }
        return Kernel.GenerateConsoleCtrlEvent(0, 0) ? 0 : 1; // CTRL_C_EVENT, everyone there
    }
}
