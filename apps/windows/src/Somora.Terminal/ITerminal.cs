namespace Somora.Terminal;

/// <summary>The terminal this program runs in, as <see cref="RemoteTerminal"/> needs it.</summary>
internal interface ITerminal
{
    /// <summary>What the person sees of it, in signs; (0, 0) when it does not say.</summary>
    (int Cols, int Rows) Size { get; }
    /// <summary>Whether the window may be asked to become larger.</summary>
    bool CanGrow { get; }
    /// <summary>From here on keys come as they are, and the terminal obeys what is written
    /// like a Unix terminal in raw mode. All three are called on another thread.</summary>
    /// <param name="ended">No more keys will come.</param>
    void Start(Action<byte[]> keys, Action resized, Action ended);
    void Write(ReadOnlySpan<byte> data);
    /// <summary>Puts back how it was before <see cref="Start"/>.</summary>
    void Restore();
}
