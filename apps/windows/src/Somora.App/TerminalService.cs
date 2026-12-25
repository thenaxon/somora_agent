using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Text;
using Somora.Core;

namespace Somora.App;

/// <summary>Opens terminals of the server in Windows Terminal. The helper beside the app
/// runs there and connects; it gets address and key from here.</summary>
/// <param name="folder">Holds the files for the helper.</param>
/// <param name="ways">What to start for a file, best first.</param>
/// <param name="start">Starts one; throws when that does not work.</param>
internal sealed class TerminalService(string folder, Func<string, IEnumerable<ProcessStartInfo>> ways, Action<ProcessStartInfo> start) : IDisposable
{
    private const string Suffix = ".terminal";
    private static readonly TimeSpan patience = TimeSpan.FromSeconds(2);

    private readonly TicketBook tickets = new();
    private readonly CancellationTokenSource ending = new();
    /// <summary>Only the app hands it out, in files only this person can read.</summary>
    private readonly string name = $"{DeviceFiles.Own}.terminal.{Guid.NewGuid():N}";
    private volatile bool isListening;

    /// <summary>For the app itself.</summary>
    public static TerminalService Make() => new(
        AppFolder.Path,
        file => File.Exists(TerminalCommand.Helper)
            ? TerminalCommand.Ways(TerminalCommand.Helper, file, TerminalCommand.WindowsTerminals(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Environment.GetEnvironmentVariable("PATH"), File.Exists))
            : throw new FileNotFoundException("the helper is not there"),
        info => Process.Start(info)?.Dispose());

    /// <summary>Only this user can reach the pipe; every ticket works once.</summary>
    public void Start()
    {
        // Left by helpers that never started.
        if (Directory.Exists(folder)) foreach (var old in Directory.EnumerateFiles(folder, $"somora-*{Suffix}")) Remove(old);
        var first = Pipe();
        isListening = true;
        _ = Task.Run(() => Listen(first));
    }

    public async Task<bool> Open(TerminalAccess access)
    {
        if (!isListening) return false;
        string ticket;
        lock (tickets) ticket = tickets.Issue(access);
        // Starting a program can take a moment, and the windows should not stand still.
        return await Task.Run(() => Open(ticket));
    }

    private bool Open(string ticket)
    {
        // In a file, because Windows Terminal puts arguments in the title and
        // the task manager shows them. The helper removes it first.
        var file = Path.Combine(folder, $"somora-{Guid.NewGuid().ToString("N")[..8]}{Suffix}");
        try
        {
            new PrivateFile<TerminalHandover>(file).Write(new(name, ticket));
            foreach (var way in ways(file))
            {
                try
                {
                    start(way);
                    return true;
                }
                catch (Win32Exception e) { Log.Write($"{Path.GetFileName(way.FileName)} did not start: {e.Message}"); }
            }
        }
        catch (Exception e) { Log.Write($"terminal did not open: {e.Message}"); }
        Remove(file);
        lock (tickets) tickets.Redeem(ticket);
        return false;
    }

    private static void Remove(string file)
    {
        try { File.Delete(file); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    // The listening side of the pipe

    private NamedPipeServerStream Pipe() => new(name, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);

    private async Task Listen(NamedPipeServerStream pipe)
    {
        try
        {
            while (true)
            {
                var isThere = false;
                try
                {
                    await pipe.WaitForConnectionAsync(ending.Token);
                    isThere = true;
                }
                // Gone again already, or somebody else.
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
                // The next one can come while this one gets its answer.
                var next = Pipe();
                if (isThere) _ = Answer(pipe);
                else await pipe.DisposeAsync();
                pipe = next;
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception e) { Log.Write($"terminals open in the web client: {e.Message}"); }
        finally
        {
            isListening = false;
            await pipe.DisposeAsync();
        }
    }

    private async Task Answer(NamedPipeServerStream pipe)
    {
        await using var own = pipe;
        try
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ending.Token);
            limit.CancelAfter(patience);
            var buffer = new byte[64];
            var count = 0;
            while (count < buffer.Length && !buffer.AsSpan(0, count).Contains((byte)'\n'))
            {
                var more = await pipe.ReadAsync(buffer.AsMemory(count), limit.Token);
                if (more == 0) break;
                count += more;
            }
            TerminalAccess? access;
            lock (tickets) access = tickets.Redeem(Encoding.UTF8.GetString(buffer, 0, count).Trim());
            if (access is null) return;
            await pipe.WriteAsync((byte[])[.. Json.Bytes(access), (byte)'\n'], limit.Token);
            // Until the helper has read it and goes: closing first could take it away.
            _ = await pipe.ReadAsync(buffer, limit.Token);
        }
        catch (Exception e) when (e is IOException or OperationCanceledException or ObjectDisposedException) { }
    }

    public void Dispose() => ending.Cancel();
}
