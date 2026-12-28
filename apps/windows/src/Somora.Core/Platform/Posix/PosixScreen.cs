using System.Runtime.Versioning;

namespace Somora.Core.Platform.Posix;

/// <summary>For the tests, which bring a person of their own: nobody is here and nothing is
/// in front.</summary>
[SupportedOSPlatform("linux")]
internal sealed class PosixScreen : IScreenSystem
{
    public PersonInput Person { get; } = new()
    {
        Idle = () => double.PositiveInfinity,
        Front = () => null,
        TopWindow = (_, _) => null,
        LetGo = () => { },
    };

    public ScreenProgram? Program(int pid)
    {
        try { return new FileInfo($"/proc/{pid}/exe").LinkTarget is { } path ? new ScreenProgram(path, 0) : null; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    public bool IsOutOfReach(int pid) => false;
    public string? Opener(string target) => null;
    public byte[]? Jpeg(byte[] picture) => null;
}
