namespace Somora.Core;

/// <summary>What the app leaves in a file for the terminal helper: where to ask, and the
/// ticket that is good for one answer. The answer, a <see cref="TerminalAccess"/> with the
/// key, only ever goes through the pipe.</summary>
/// <param name="Pipe">Its name.</param>
public sealed record TerminalHandover(string Pipe, string Ticket)
{
    /// <summary>Tells the helper that the window is its own and closes with it.</summary>
    public const string OwnWindow = "--own-window";
}
