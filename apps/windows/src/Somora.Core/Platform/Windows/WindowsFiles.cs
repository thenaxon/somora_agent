using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Somora.Core.Platform.Windows;

[SupportedOSPlatform("windows")]
internal sealed unsafe class WindowsFileSystem : IDeviceFileSystem
{
    public bool IsPlain(string path) => WindowsPaths.IsPlain(path);

    /// <summary>For the system calls. "..", which Windows takes away before it looks at any
    /// link, goes here, so that every call means the same file.</summary>
    private static string Full(string path)
    {
        var full = Path.GetFullPath(path);
        // Names like NUL and COM1 are devices in every folder on some versions.
        return full.StartsWith(@"\\.\", StringComparison.Ordinal) ? throw new FileSystemRefusal("ENOENT", "No such file or directory") : WindowsPaths.Long(full);
    }

    /// <summary>For looking only: nothing about its content, so no other program is in the way.</summary>
    private static SafeFileHandle Look(string full, bool atLink = false)
    {
        var file = Kernel.CreateFile(full, Kernel.ReadAttributes, Kernel.ShareAll, null, Kernel.OpenExisting, Kernel.BackupSemantics | (atLink ? Kernel.OpenLink : 0), 0);
        if (!file.IsInvalid) return file;
        var problem = Marshal.GetLastPInvokeError();
        file.Dispose();
        throw Kernel.Refusal(problem);
    }

    private static bool IsFolder(string full) => Kernel.GetFileAttributes(full) is not Kernel.NoAttributes and var found && (found & Kernel.IsFolder) != 0;

    public string RealPath(string path)
    {
        var full = Full(path);
        SafeFileHandle file;
        try { file = Look(full); }
        catch (FileSystemRefusal e) when (e.Code == "ENOENT" && Path.GetDirectoryName(full) is { } above && Kernel.GetFileAttributes(above) is not Kernel.NoAttributes and var found && (found & Kernel.IsFolder) == 0)
        {
            // Below a file: Windows says only that it is not there.
            throw Kernel.Refusal(267);
        }
        using (file)
        {
            // With its letter; a drive without one is named by its number.
            var final = Final(file, 0) ?? Final(file, 1) ?? throw Kernel.Refusal();
            var usual = WindowsPaths.Usual(final);
            // Some servers leave short names (SOMORA~1) as they are.
            return usual.StartsWith(@"\\", StringComparison.Ordinal) && usual.Contains('~') ? WithLongNames(usual) : usual;
        }
    }

    private static string? Final(SafeFileHandle file, uint flags)
    {
        var buffer = new char[1024];
        while (true)
        {
            uint length;
            fixed (char* start = buffer) length = Kernel.GetFinalPathName(file, start, (uint)buffer.Length, flags);
            if (length == 0) return null;
            if (length < buffer.Length) return new string(buffer, 0, (int)length);
            buffer = new char[length + 1];
        }
    }

    private static string WithLongNames(string path)
    {
        var buffer = new char[32768];
        fixed (char* start = buffer)
        {
            var length = Kernel.GetLongPathName(WindowsPaths.Long(path), start, (uint)buffer.Length);
            return length == 0 || length >= buffer.Length ? throw Kernel.Refusal() : WindowsPaths.Usual(new string(start, 0, (int)length));
        }
    }

    private static DeviceFiles.Stat Of(uint attributes, uint tag, uint sizeHigh, uint sizeLow, uint writtenLow, uint writtenHigh) =>
        new((attributes & Kernel.IsFolder) != 0 ? 0 : (long)sizeHigh << 32 | sizeLow, WindowsPaths.Seconds(writtenLow, writtenHigh), WindowsPaths.Mode(attributes, tag));

    public DeviceFiles.Stat Stat(SafeHandle file)
    {
        // A pipe or another device: neither a file nor a folder.
        if (Kernel.GetFileType(file) != 1) return new(0, 0, 0x1000);
        if (!Kernel.GetFileInformationByHandle(file, out var about)) throw Kernel.Refusal();
        Kernel.AttributeTag kind = default;
        if ((about.Attributes & Kernel.IsReparsePoint) != 0) Kernel.GetFileInformationByHandleEx(file, 9, &kind, (uint)sizeof(Kernel.AttributeTag)); // FileAttributeTagInfo
        return Of(about.Attributes, kind.Tag, about.SizeHigh, about.SizeLow, about.WrittenLow, about.WrittenHigh);
    }

    public DeviceFiles.Stat Stat(string path)
    {
        using var file = Look(Full(path));
        return Stat(file);
    }

    public DeviceFiles.Stat LinkStat(string path)
    {
        var full = Full(path);
        try
        {
            using var file = Look(full, atLink: true);
            return Stat(file);
        }
        catch (FileSystemRefusal e) when (e.Code is "EACCES" or "EBUSY")
        {
            // Closed to this person, or held by Windows itself, as pagefile.sys is. Its
            // folder tells as much. The name is a real one here, no pattern.
            var search = Kernel.FindFirstFile(full, out var found);
            if (search == -1) throw;
            Kernel.FindClose(search);
            return Of(found.Attributes, found.Tag, found.SizeHigh, found.SizeLow, found.WrittenLow, found.WrittenHigh);
        }
    }

    public IReadOnlyList<string> Names(string folder)
    {
        var full = Full(folder);
        using (var there = Kernel.CreateFile(full, Kernel.ListFolder, Kernel.ShareAll, null, Kernel.OpenExisting, Kernel.BackupSemantics, 0))
        {
            // The system's own reason when it refuses, and a file is no folder.
            if (there.IsInvalid) throw Kernel.Refusal();
            if (!Stat(there).IsFolder) throw Kernel.Refusal(267);
        }
        try { return [.. Directory.EnumerateFileSystemEntries(full).Select(e => Path.GetFileName(e))]; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { throw Kernel.Refusal(e.HResult & 0xFFFF); }
    }

    public SafeFileHandle OpenForReading(string path)
    {
        // Folders can be opened too; who asks looks at what it is.
        var file = Kernel.CreateFile(Full(path), Kernel.GenericRead, Kernel.ShareAll, null, Kernel.OpenExisting, Kernel.BackupSemantics, 0);
        return file.IsInvalid ? throw Kernel.Refusal() : file;
    }

    public SafeFileHandle OpenForWriting(string path, bool mustBeNew, bool isPrivate) => OpenForWriting(path, mustBeNew, isPrivate, isInherited: false);

    /// <param name="isInherited">A program started with it as its output can use it.</param>
    public static SafeFileHandle OpenForWriting(string path, bool mustBeNew, bool isPrivate, bool isInherited)
    {
        var full = Full(path);
        var descriptor = isPrivate ? WindowsPrivateStorage.ForFile().GetSecurityDescriptorBinaryForm() : null;
        fixed (byte* start = descriptor)
        {
            var security = new Kernel.SecurityAttributes { Length = (uint)sizeof(Kernel.SecurityAttributes), Descriptor = (nint)start, Inherit = isInherited ? 1 : 0 };
            var access = mustBeNew && !isInherited ? Kernel.GenericWrite | Kernel.ReadAttributes : Kernel.AppendOnly;
            var file = Kernel.CreateFile(full, access, Kernel.ShareAll, &security, mustBeNew ? Kernel.CreateNew : Kernel.OpenAlways, Kernel.IsNormal, 0);
            if (!file.IsInvalid) return file;
            var problem = Marshal.GetLastPInvokeError();
            file.Dispose();
            throw problem == 5 && IsFolder(full) ? new FileSystemRefusal("EISDIR", "Is a directory") : Kernel.Refusal(problem);
        }
    }

    /// <summary>Windows has rights of another kind. Of these only "nobody may write" has a
    /// counterpart, the read-only mark; <see cref="Replace"/> keeps the rest.</summary>
    public void SetPermissions(SafeHandle file, int permissions)
    {
        if (!Kernel.GetFileInformationByHandle(file, out var about)) throw Kernel.Refusal();
        var info = new Kernel.BasicInformation { Attributes = Marked(about.Attributes, (permissions & 0x80 /* 0200 */) == 0) };
        if (!Kernel.SetFileInformationByHandle(file, 0, &info, (uint)sizeof(Kernel.BasicInformation))) throw Kernel.Refusal(); // FileBasicInfo
    }

    private static uint Marked(uint attributes, bool isReadOnly)
    {
        var to = isReadOnly ? attributes | Kernel.IsReadOnly : attributes & ~Kernel.IsReadOnly;
        // 0 would mean: as it is.
        return to == 0 ? Kernel.IsNormal : to;
    }

    public void Write(SafeHandle file, ReadOnlySpan<byte> content)
    {
        fixed (byte* start = content)
        {
            var done = 0;
            while (done < content.Length)
            {
                if (!Kernel.WriteFile(file, start + done, (uint)Math.Min(content.Length - done, 1 << 20), out var count, 0)) throw Kernel.Refusal();
                done += (int)count;
            }
        }
    }

    /// <summary>The new file takes over who may use the old one, its other marks and when it
    /// was made. Whether it is read-only comes from the new one.</summary>
    public void Replace(string from, string to)
    {
        var (made, old) = (Full(from), Full(to));
        var before = Kernel.GetFileAttributes(old);
        if (before == Kernel.NoAttributes)
        {
            Move(made, old);
            return;
        }
        // Neither may carry the mark meanwhile, or Windows refuses.
        var wanted = Kernel.GetFileAttributes(made);
        var isReadOnly = wanted != Kernel.NoAttributes && (wanted & Kernel.IsReadOnly) != 0;
        if (isReadOnly) Kernel.SetFileAttributes(made, Marked(wanted, false));
        if ((before & Kernel.IsReadOnly) != 0) Kernel.SetFileAttributes(old, Marked(before, false));
        if (!Kernel.ReplaceFile(old, made, null, 0x2, 0, 0)) // REPLACEFILE_IGNORE_MERGE_ERRORS
        {
            var problem = Marshal.GetLastPInvokeError();
            // A file system that does not have this, or the old one is gone (1177: Windows took it away itself).
            if (problem is 1 or 2 or 50 or 1177) Move(made, old);
            else
            {
                if ((before & Kernel.IsReadOnly) != 0) Kernel.SetFileAttributes(old, before);
                throw Kernel.Refusal(problem);
            }
        }
        if (isReadOnly) Kernel.SetFileAttributes(old, Marked(before, true));
    }

    private static void Move(string from, string to)
    {
        if (!Kernel.MoveFile(from, to, 0x1)) throw Kernel.Refusal(); // MOVEFILE_REPLACE_EXISTING
    }

    public void Delete(string path)
    {
        if (!Kernel.DeleteFile(Full(path))) throw Kernel.Refusal();
    }

    public void MakeFolder(string path)
    {
        if (Directory.Exists(path)) return;
        if (Path.GetDirectoryName(path) is { Length: > 0 } above) MakeFolder(above);
        if (Kernel.CreateFolder(Full(path), 0)) return;
        var problem = Kernel.Refusal();
        // Somebody else was quicker.
        if (!Directory.Exists(path)) throw problem;
    }
}
