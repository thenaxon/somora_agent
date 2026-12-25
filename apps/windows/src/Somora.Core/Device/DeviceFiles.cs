using System.Globalization;
using System.Text.Json.Serialization;
using Microsoft.Win32.SafeHandles;
using Somora.Core.Platform;

namespace Somora.Core;

/// <summary>Files on this machine, for agents. Every call works with the place a path
/// really leads to and refuses the app's own folders: the keys and what
/// agents may do stand there.</summary>
public static class DeviceFiles
{
    /// <param name="Mtime">Seconds since 1970.</param>
    /// <param name="Mode">With the file type, as POSIX has it.</param>
    public readonly record struct Stat(long Size, long Mtime, int Mode)
    {
        [JsonIgnore]
        public bool IsFile => (Mode & 0xF000) == 0x8000;
        [JsonIgnore]
        public bool IsFolder => (Mode & 0xF000) == 0x4000;
    }

    public sealed record Entry(string Name, long Size, long Mtime, int Mode);

    /// <summary>The app's folders all carry its identifier. Whatever the app stores
    /// keys or pairings in has to have a part that begins with this.</summary>
    public const string Own = "ai.somora.windows";

    private static IDeviceFileSystem Disk => DevicePlatform.Current.Files;

    public static bool IsOwn(string path) =>
        path.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Any(p => p.StartsWith(Own, StringComparison.OrdinalIgnoreCase));

    /// <summary>A refusal of the system, with the path as it was asked for.</summary>
    private static T Asked<T>(string path, Func<T> work)
    {
        try { return work(); } catch (FileSystemRefusal e) { throw Failure(e, path); }
    }

    private static void Asked(string path, Action work) => Asked(path, () =>
    {
        work();
        return true;
    });

    private static DeviceFailure Failure(FileSystemRefusal e, string path) => new(e.Code, $"{e.Message}: {path}");

    /// <summary>Where <paramref name="path"/> leads, links followed; what does not exist yet is
    /// added as it stands.</summary>
    public static string Settle(string path)
    {
        if (!Path.IsPathFullyQualified(path) || path.Contains('\0')) throw new DeviceFailure("bad-path", $"Not an absolute path: {path}");
        if (!Disk.IsPlain(path)) throw new DeviceFailure("bad-path", $"Not the path of a file or folder: {path}");
        if (IsOwn(path)) throw new DeviceFailure("app-files");
        var there = path;
        var rest = new Stack<string>();
        while (true)
        {
            try
            {
                var settled = rest.Aggregate(Disk.RealPath(there), (folder, part) => (Path.EndsInDirectorySeparator(folder) ? folder : folder + Path.DirectorySeparatorChar) + part);
                return IsOwn(settled) ? throw new DeviceFailure("app-files") : settled;
            }
            catch (FileSystemRefusal missing)
            {
                there = Path.TrimEndingDirectorySeparator(there);
                var above = Path.GetDirectoryName(there);
                if (missing.Code != "ENOENT" || above is null) throw Failure(missing, path);
                // A link to nowhere: writing would go where it points.
                if (IsThere(there, out _)) throw new DeviceFailure("ENOENT", $"{there} is a link to something that does not exist");
                var part = Path.GetFileName(there);
                if (part is ".." or ".") throw Failure(missing, path);
                // Only more separators.
                if (part.Length > 0) rest.Push(part);
                there = above;
            }
        }
    }

    private static bool IsThere(string path, out Stat about)
    {
        try
        {
            about = Disk.LinkStat(path);
            return true;
        }
        catch (FileSystemRefusal)
        {
            about = default;
            return false;
        }
    }

    public static Stat About(string path)
    {
        var real = Settle(path);
        return Asked(path, () => Disk.Stat(real));
    }

    /// <summary>Of something that exists.</summary>
    public static string Resolve(string path)
    {
        var real = Settle(path);
        Asked(path, () => Disk.LinkStat(real));
        return real;
    }

    /// <summary>Entries as they are: a link is one, not what it points to.</summary>
    public static IReadOnlyList<Entry> List(string path)
    {
        var real = Settle(path);
        var entries = new List<Entry>();
        foreach (var name in Asked(path, () => Disk.Names(real)))
        {
            // Gone in between.
            if (IsThere(Path.Combine(real, name), out var found)) entries.Add(new Entry(name, found.Size, found.Mtime, found.Mode));
        }
        return entries;
    }

    /// <summary>Opens a file for reading; the caller closes it.</summary>
    public static FileStream OpenForReading(string path)
    {
        var real = Settle(path);
        var file = Asked(path, () => Disk.OpenForReading(real));
        try
        {
            var about = Asked(path, () => Disk.Stat(file));
            if (about.IsFolder) throw new DeviceFailure("EISDIR", $"That is a folder: {path}");
            if (!about.IsFile) throw new DeviceFailure("not-a-file", $"Not a regular file: {path}");
            return new FileStream(file, FileAccess.Read, bufferSize: 0);
        }
        catch
        {
            file.Dispose();
            throw;
        }
    }

    /// <summary>The next piece; null at the end.</summary>
    public static byte[]? ReadPiece(FileStream file)
    {
        var data = new byte[DeviceProtocol.Piece];
        var count = file.Read(data);
        return count == 0 ? null : count == data.Length ? data : data[..count];
    }

    /// <param name="check">Throws when it is no longer wanted.</param>
    public static void Write(string path, ReadOnlyMemory<byte> content, string mode, long? permissions, Action? check = null)
    {
        var real = Settle(path);
        switch (mode)
        {
            case "create":
                Put(content, real, mustBeNew: true, null, path, check);
                break;
            case "append":
                Put(content, real, mustBeNew: false, null, path, check);
                break;
            case "replace":
                var isThere = IsThere(real, out var old);
                if (isThere && !old.IsFile) throw new DeviceFailure("not-a-file", $"Not a regular file: {path}");
                // Written beside it and then put in its place, so nobody ever
                // reads half of it.
                var made = $"{real}.somora-tmp.{Guid.NewGuid().ToString("N", CultureInfo.InvariantCulture)[..8].ToUpperInvariant()}";
                try
                {
                    Put(content, made, mustBeNew: true, (int?)(permissions & 0xFFF) ?? (isThere ? old.Mode & 0xFFF : null), path, null);
                    check?.Invoke();
                    Asked(path, () => Disk.Replace(made, real));
                }
                catch
                {
                    Remove(made);
                    throw;
                }
                break;
            default: throw new DeviceFailure("bad-mode", $"Unknown way to write: {mode}");
        }
    }

    private static void Remove(string path)
    {
        try { Disk.Delete(path); } catch (FileSystemRefusal) { }
    }

    private static void Put(ReadOnlyMemory<byte> content, string path, bool mustBeNew, int? permissions, string shown, Action? check)
    {
        // With rights of its own nobody else may read it before it has them.
        using SafeFileHandle file = Asked(shown, () => Disk.OpenForWriting(path, mustBeNew, isPrivate: permissions is not null));
        try { check?.Invoke(); }
        catch
        {
            // Only what was made here just now.
            if (mustBeNew) Remove(path);
            throw;
        }
        if (permissions is { } rights) Asked(shown, () => Disk.SetPermissions(file, rights));
        Asked(shown, () => Disk.Write(file, content.Span));
    }

    /// <summary>With the folders above it.</summary>
    public static void MakeFolder(string path, Action? check = null)
    {
        var real = Settle(path);
        check?.Invoke();
        Asked(path, () => Disk.MakeFolder(real));
    }

    /// <summary>ripgrep's arguments. Built here and not taken from the server: some
    /// of its options run programs, which "files" does not allow.</summary>
    public static IReadOnlyList<string> SearchArguments(DeviceRequest request, string path)
    {
        List<string> to = ["--no-config", "--no-messages", "--no-require-git"];
        if (request.Pattern is { } pattern)
        {
            if (request.FilesOnly == true)
            {
                to.Add("--files-with-matches");
            }
            else
            {
                to.AddRange(["--json", string.Create(CultureInfo.InvariantCulture, $"--max-count={Math.Max(1, request.Limit ?? 50)}")]);
                if (request.Context is > 0 and { } lines) to.Add(string.Create(CultureInfo.InvariantCulture, $"--context={Math.Min(5, lines)}"));
            }
            if (request.Include is { } include) to.Add($"--glob={include}");
            if (request.CaseInsensitive == true) to.Add("--ignore-case");
            to.Add($"--regexp={pattern}");
        }
        else
        {
            to.Add("--files");
        }
        return [.. to, $"--iglob=!**/{Own}*", "--", path];
    }
}
