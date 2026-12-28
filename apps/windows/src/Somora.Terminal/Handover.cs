using System.IO.Pipes;
using System.Text.Json;
using Somora.Core;

namespace Somora.Terminal;

internal static class Handover
{
    private static readonly TimeSpan patience = TimeSpan.FromSeconds(5);

    /// <summary>Trades the ticket in the file for the server's address and key. The file is
    /// removed first. Null when there is no answer.</summary>
    public static async Task<TerminalAccess?> Ask(string path)
    {
        var handover = new PrivateFile<TerminalHandover>(path).Read();
        if (handover is null) return null;
        try { File.Delete(path); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        try
        {
            using var limit = new CancellationTokenSource(patience);
            // The name is only in that file, so whoever listens there is the app. Not
            // CurrentUserOnly: it would refuse when Terminal runs as administrator.
            await using var pipe = new NamedPipeClientStream(".", handover.Pipe, PipeDirection.InOut, PipeOptions.Asynchronous);
            await pipe.ConnectAsync(limit.Token);
            await pipe.WriteAsync(System.Text.Encoding.UTF8.GetBytes(handover.Ticket + "\n"), limit.Token);
            using var reader = new StreamReader(pipe, leaveOpen: true);
            return await reader.ReadLineAsync(limit.Token) is { } answer ? JsonSerializer.Deserialize<TerminalAccess>(answer, Json.Options) : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or OperationCanceledException or TimeoutException or JsonException) { return null; }
    }
}
