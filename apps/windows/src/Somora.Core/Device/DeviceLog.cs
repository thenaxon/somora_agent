using System.Globalization;
using System.Text;
using Somora.Core.Platform;

namespace Somora.Core;

/// <summary>What agents did here, one line each, a file per month. Neither the
/// content of files nor the output of commands. Nothing is deleted.</summary>
public sealed class DeviceLog(string folder)
{
    public string Folder { get; } = folder;

    public sealed record Line(int Id, string Time, string Who, string Kind, string What, string Outcome);

    /// <summary>In the person's own time.</summary>
    public static string Stamp(DateTimeOffset date, string format) => date.ToLocalTime().ToString(format, CultureInfo.InvariantCulture);

    public string File(DateTimeOffset? date = null) => Path.Combine(Folder, $"{Stamp(date ?? DateTimeOffset.Now, "yyyy-MM")}.log");

    public void Add(DeviceDeed deed)
    {
        // One line and one column each, whatever is in a command.
        static string Clean(string text) => text.Replace("\\", "\\\\", StringComparison.Ordinal).Replace("\n", "\\n", StringComparison.Ordinal).Replace("\r", "\\r", StringComparison.Ordinal).Replace("\t", "\\t", StringComparison.Ordinal);
        var seconds = ((deed.Ended ?? DateTimeOffset.Now) - deed.Started).TotalSeconds;
        var took = seconds < 1 ? "" : seconds < 120 ? string.Create(CultureInfo.InvariantCulture, $", {(long)seconds} s") : string.Create(CultureInfo.InvariantCulture, $", {(long)(seconds / 60)} min");
        string[] columns = [Stamp(deed.Started, "yyyy-MM-dd HH:mm:ss"), deed.Session is null ? deed.Agent : $"{deed.Agent}/{deed.Session}", deed.Kind, deed.Command, (deed.Outcome ?? "") + took];
        var storage = DevicePlatform.Current.Storage;
        storage.MakeFolder(Folder);
        storage.Append(File(deed.Started), Encoding.UTF8.GetBytes(string.Join('\t', columns.Select(Clean)) + "\n"));
    }

    /// <summary>The latest lines of this month and the one before, newest first.</summary>
    public IReadOnlyList<Line> Latest(int count = 1000)
    {
        var now = DateTimeOffset.Now;
        var lines = new[] { now.AddMonths(-1), now }.SelectMany(d => Read(File(d)).Split('\n', StringSplitOptions.RemoveEmptyEntries)).ToList();
        var latest = new List<Line>();
        for (var i = lines.Count - 1; i >= Math.Max(0, lines.Count - count); i--)
        {
            var parts = lines[i].Split('\t');
            if (parts.Length == 5) latest.Add(new Line(i, parts[0], parts[1], parts[2], parts[3], parts[4]));
        }
        return latest;
    }

    /// <summary>A column for people. In the file a backslash stands twice, or a folder that begins
    /// with "n" would look like a new line; Windows' paths are full of them.</summary>
    public static string Shown(string text) => text.Replace(@"\\", @"\", StringComparison.Ordinal);

    private static string Read(string path)
    {
        try
        {
            using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(file, Encoding.UTF8);
            return reader.ReadToEnd();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return ""; }
    }
}
