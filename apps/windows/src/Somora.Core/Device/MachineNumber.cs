namespace Somora.Core;

/// <summary>The hardware number this machine is known by. Read once and then kept: the server
/// tells machines apart by it, and on a PC it can change, with a new mainboard or its
/// firmware, or be missing at one start and there at the next.</summary>
/// <param name="read">Asks the machine.</param>
public sealed class MachineNumber(string path, Func<string> read)
{
    private sealed record Kept(string Number);

    private readonly PrivateFile<Kept> file = new(path);

    /// <summary>Stores it the first time, and throws when that fails: with a number that is
    /// not kept, this could be another machine tomorrow.</summary>
    public string Value()
    {
        if (file.Read() is { Number.Length: > 0 } kept) return kept.Number;
        var number = read();
        file.Write(new Kept(number));
        return number;
    }
}
