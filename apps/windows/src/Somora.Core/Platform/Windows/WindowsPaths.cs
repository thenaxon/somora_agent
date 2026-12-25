namespace Somora.Core.Platform.Windows;

/// <summary>What of the file system is only about texts and numbers, so that it is
/// tested without Windows.</summary>
internal static class WindowsPaths
{
    /// <summary>Whether a path names a file or folder and nothing else. `\\?\` and `\\.\`
    /// lead past the rules for names or to devices, and a colon after the drive names a
    /// second content of a file (`name:stream`) or the inside of a folder.</summary>
    public static bool IsPlain(string path)
    {
        var plain = path.Replace('/', '\\');
        if (plain.StartsWith(@"\\?\", StringComparison.Ordinal) || plain.StartsWith(@"\\.\", StringComparison.Ordinal) || plain.StartsWith(@"\??\", StringComparison.Ordinal)) return false;
        return plain.IndexOf(':', plain.Length > 1 && plain[1] == ':' ? 2 : 0) < 0;
    }

    /// <summary>A path as Windows gives it for an open file, as people write it. One without
    /// a letter or share (`\\?\Volume{…}\`) stays.</summary>
    public static string Usual(string final)
    {
        const string prefix = @"\\?\", share = @"\\?\UNC\";
        if (final.StartsWith(share, StringComparison.OrdinalIgnoreCase)) return @"\\" + final[share.Length..];
        return final.StartsWith(prefix, StringComparison.Ordinal) && final.Length > prefix.Length + 1 && final[prefix.Length + 1] == ':' ? final[prefix.Length..] : final;
    }

    /// <summary>For people: the server joins paths with "/", which Windows takes, too.</summary>
    public static string Shown(string path) => path.Replace('/', '\\');

    /// <summary>For the system calls: without this prefix they end at 260 signs.</summary>
    /// <param name="full">Whole, with backslashes and without "..".</param>
    public static string Long(string full) =>
        full.Length < 240 || full.StartsWith(@"\\?\", StringComparison.Ordinal) ? full
        : full.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + full[2..]
        : @"\\?\" + full;

    /// <summary>The mode as Node makes it up on Windows: the type, and whether it may be written.</summary>
    /// <param name="tag">What kind of link, for a reparse point; other kinds, such as a file
    /// that OneDrive holds, are files and folders.</param>
    public static int Mode(uint attributes, uint tag)
    {
        const uint isReadOnly = 0x1, isFolder = 0x10, isReparsePoint = 0x400;
        if ((attributes & isReparsePoint) != 0 && tag is 0xA000000C or 0xA0000003) return 0xA000 | 0x1FF; // 0777
        if ((attributes & isFolder) != 0) return 0x4000 | 0x1FF;
        return 0x8000 | ((attributes & isReadOnly) != 0 ? 0x124 /* 0444 */ : 0x1B6 /* 0666 */);
    }

    /// <summary>Seconds since 1970 from the two halves of a Windows time.</summary>
    public static long Seconds(uint low, uint high) => (long)Math.Floor((((long)high << 32 | low) - 116_444_736_000_000_000L) / 10_000_000.0);

    /// <summary>A number of Windows as Node names it, with the words a Mac has for it; null:
    /// Windows' own, in its language.</summary>
    public static (string Code, string? Text) Problem(int number) => number switch
    {
        // Not found: the file, its folder, the drive, the server, the share; or no name at all.
        2 or 3 or 15 or 53 or 67 or 123 or 161 => ("ENOENT", "No such file or directory"),
        5 or 1314 or 1920 => ("EACCES", "Permission denied"),
        // Another program has it open for itself.
        32 or 33 or 1175 => ("EBUSY", "Resource busy"),
        80 or 183 => ("EEXIST", "File exists"),
        267 => ("ENOTDIR", "Not a directory"),
        145 => ("ENOTEMPTY", "Directory not empty"),
        39 or 112 => ("ENOSPC", "No space left on device"),
        19 => ("EROFS", "Read-only file system"),
        206 => ("ENAMETOOLONG", "File name too long"),
        1921 => ("ELOOP", "Too many levels of symbolic links"),
        _ => (string.Create(System.Globalization.CultureInfo.InvariantCulture, $"E{number}"), null),
    };
}
