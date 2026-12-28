using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Somora.Core.Platform;

namespace Somora.Core;

/// <summary>This machine as an agent's machine on one server. What agents may do
/// stands here and not on the server.</summary>
public sealed record Pairing
{
    public required string Id { get; init; }
    /// <summary>Opens the line to the server, nothing else.</summary>
    public required string Secret { get; init; }
    public required string Name { get; init; }
    public required Allows Allows { get; init; }
    [JsonRequired]
    public bool IsPaused { get; init; }
    /// <summary>With files and commands: agents also see and use windows. A field
    /// of its own, so that an older app still reads the file, and one a file
    /// from before the screen does not have.</summary>
    public bool Screen { get; init; }

    /// <summary>What the server is told: the screen counts only on top of commands.</summary>
    [JsonIgnore]
    public bool AllowsScreen => Screen && Allows == Allows.FilesAndCommands;

    /// <summary>Without the secret, so that it does not end up in a log.</summary>
    public override string ToString() => $"Pairing {{ Id = {Id}, Name = {Name}, Allows = {Allows}, IsPaused = {IsPaused}, Screen = {Screen} }}";
}

public sealed class PairingFile(string path)
{
    private readonly PrivateFile<Dictionary<string, Pairing>> file = new(path);

    public Pairing? Pairing(Uri server) => file.Read()?.GetValueOrDefault(server.OriginalString);

    public void Set(Pairing? pairing, Uri server)
    {
        var all = file.Read() ?? [];
        if (pairing is null) all.Remove(server.OriginalString);
        else all[server.OriginalString] = pairing;
        file.Write(all);
    }
}

/// <summary>The machine itself. Called as in the Mac app.</summary>
public static partial class ThisMac
{
    /// <summary>What tells this machine from others, the same on every server. The
    /// hardware number itself stays here.</summary>
    public static string Mark(string hardwareNumber) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes($"somora-machine:{hardwareNumber.Trim().ToUpperInvariant()}")));

    /// <summary>As in the system's settings, "Ada's MacBook Pro".</summary>
    public static string ComputerName => DevicePlatform.Current.Machine.ComputerName;

    /// <summary>A name agents can use, from what the machine is called.</summary>
    public static string SuggestedName(string computerName)
    {
        var plain = computerName.ToLowerInvariant().Normalize(NormalizationForm.FormD)
            .Where(c => CharUnicodeInfo.GetUnicodeCategory(c) != UnicodeCategory.NonSpacingMark)
            .Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-');
        var name = string.Join('-', string.Concat(plain).Split('-', StringSplitOptions.RemoveEmptyEntries));
        // The kind of Mac alone, without whose it is.
        foreach (var kind in new[] { "macbook", "mac-studio", "mac-mini", "mac-pro", "imac" })
        {
            if (name.Contains(kind, StringComparison.Ordinal) || name.Contains(kind.Replace("-", "", StringComparison.Ordinal), StringComparison.Ordinal)) return kind;
        }
        return name.Length == 0 ? "mac" : name;
    }

    [GeneratedRegex(@"\A[A-Za-z0-9_-]+\z")]
    private static partial Regex Name { get; }

    public static bool IsName(string text) => Name.IsMatch(text);
}
