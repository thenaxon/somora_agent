using System.Buffers.Binary;
using System.Runtime.Versioning;
using Microsoft.Win32;

namespace Somora.Core.Platform.Windows;

/// <summary>There is no tmux for Windows, so no sessions and none in `programs`.</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsTmux : ITmux
{
    public string? Program => null;
}

[SupportedOSPlatform("windows")]
internal sealed class WindowsMachineIdentity : IMachineIdentity
{
    /// <summary>The app keeps what it once used (<see cref="MachineNumber"/>), so a new
    /// mainboard firmware does not make another machine of this one.</summary>
    public string HardwareNumber => Smbios.Choose(Smbios.Uuid(Firmware()), Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Cryptography", "MachineGuid", null) as string, ComputerName);

    private static unsafe byte[] Firmware()
    {
        const uint provider = 0x52534D42; // RSMB
        var size = Kernel.GetSystemFirmwareTable(provider, 0, null, 0);
        var table = new byte[size];
        fixed (byte* start = table) return Kernel.GetSystemFirmwareTable(provider, 0, start, size) == size ? table : [];
    }

    public string ComputerName => Environment.MachineName;
    public string Model => Registry.GetValue(@"HKEY_LOCAL_MACHINE\HARDWARE\DESCRIPTION\System\BIOS", "SystemProductName", null) as string ?? "";
    public string System
    {
        get
        {
            var v = Environment.OSVersion.Version;
            return $"Windows {v.Major}.{v.Minor}.{v.Build}";
        }
    }
    public string SshFolder => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "ssh");
}

/// <summary>What the firmware says about the machine.</summary>
internal static class Smbios
{
    /// <summary>The UUID in the table "System Information", as Windows writes it
    /// (Win32_ComputerSystemProduct); null when there is none.</summary>
    /// <param name="raw">RawSMBIOSData: eight bytes, then the tables.</param>
    public static string? Uuid(ReadOnlySpan<byte> raw)
    {
        if (raw.Length < 8) return null;
        var rest = raw[8..];
        rest = rest[..(int)Math.Min(BinaryPrimitives.ReadUInt32LittleEndian(raw[4..]), (uint)rest.Length)];
        while (rest.Length >= 4)
        {
            var (type, length) = (rest[0], rest[1]);
            if (length < 4 || length > rest.Length) return null;
            if (type == 1) return length >= 24 ? new Guid(rest.Slice(8, 16)).ToString().ToUpperInvariant() : null;
            // Its texts follow, and two zeros after the last.
            var texts = rest[length..];
            var end = texts.IndexOf((ReadOnlySpan<byte>)[0, 0]);
            if (end < 0) return null;
            rest = texts[(end + 2)..];
        }
        return null;
    }

    /// <summary>Boards without a number of their own say only zeros or only ones; those would
    /// all be the same machine.</summary>
    public static string Choose(string? uuid, string? machineGuid, string computerName)
    {
        if (uuid is not null && !uuid.StartsWith("00000000-", StringComparison.Ordinal) && !uuid.StartsWith("FFFFFFFF-", StringComparison.OrdinalIgnoreCase)) return uuid;
        return string.IsNullOrWhiteSpace(machineGuid) ? computerName : machineGuid;
    }
}
