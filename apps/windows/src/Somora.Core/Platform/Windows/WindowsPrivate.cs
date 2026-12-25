using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using Microsoft.Win32;

namespace Somora.Core.Platform.Windows;

/// <summary>An ACL with one entry, the person, and nothing inherited: what 0600 and
/// 0700 say. Compiled, but not run on Windows yet (phase 2).</summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsPrivateStorage : IPrivateStorage
{
    private static SecurityIdentifier Person
    {
        get
        {
            using var identity = WindowsIdentity.GetCurrent();
            return identity.User ?? throw new InvalidOperationException("Windows does not say who is signed in.");
        }
    }

    private static FileSecurity ForFile()
    {
        var security = new FileSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(Person, FileSystemRights.FullControl, AccessControlType.Allow));
        return security;
    }

    public void MakeFolder(string path)
    {
        if (Directory.Exists(path)) return;
        var security = new DirectorySecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(Person, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        security.CreateDirectory(path);
    }

    public void Create(string path, ReadOnlySpan<byte> content)
    {
        using var file = new FileInfo(path).Create(FileMode.CreateNew, FileSystemRights.Write, FileShare.None, 4096, FileOptions.None, ForFile());
        file.Write(content);
    }

    public void Append(string path, ReadOnlySpan<byte> content)
    {
        // With this right alone Windows itself puts every write at the end.
        using var file = new FileInfo(path).Create(FileMode.Append, FileSystemRights.AppendData | FileSystemRights.Synchronize, FileShare.ReadWrite, 1, FileOptions.None, ForFile());
        file.Write(content);
    }
}

/// <summary>DPAPI, for this person on this machine. Called directly, because
/// ProtectedData is a package of its own. Compiled, but not run on Windows yet
/// (phase 2).</summary>
[SupportedOSPlatform("windows")]
internal sealed partial class WindowsKeyProtection : IKeyProtection
{
    private const uint NoUi = 0x1;

    [StructLayout(LayoutKind.Sequential)]
    private struct Blob
    {
        public int Size;
        public nint Data;
    }

    [LibraryImport("crypt32.dll", EntryPoint = "CryptProtectData", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ProtectData(in Blob from, nint about, nint entropy, nint reserved, nint prompt, uint flags, out Blob to);

    [LibraryImport("crypt32.dll", EntryPoint = "CryptUnprotectData", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool UnprotectData(in Blob from, nint about, nint entropy, nint reserved, nint prompt, uint flags, out Blob to);

    [LibraryImport("kernel32.dll")]
    private static partial nint LocalFree(nint memory);

    public byte[] Protect(byte[] content) => Run(content, isProtecting: true);
    public byte[] Unprotect(byte[] content) => Run(content, isProtecting: false);

    private static byte[] Run(byte[] content, bool isProtecting)
    {
        var held = GCHandle.Alloc(content, GCHandleType.Pinned);
        try
        {
            var from = new Blob { Size = content.Length, Data = held.AddrOfPinnedObject() };
            var isDone = isProtecting ? ProtectData(from, 0, 0, 0, 0, NoUi, out var to) : UnprotectData(from, 0, 0, 0, 0, NoUi, out to);
            if (!isDone) throw new CryptographicException(new Win32Exception(Marshal.GetLastPInvokeError()).Message);
            try
            {
                var result = new byte[to.Size];
                Marshal.Copy(to.Data, result, 0, to.Size);
                return result;
            }
            finally { LocalFree(to.Data); }
        }
        finally { held.Free(); }
    }
}

[SupportedOSPlatform("windows")]
internal sealed class WindowsMachineIdentity : IMachineIdentity
{
    /// <summary>TODO(phase 5): SMBIOS UUID or MachineGuid is not decided. The server
    /// tells machines apart by it, so it must not change afterwards.</summary>
    public string HardwareNumber => throw Later.Phase5("The number of this machine");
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
