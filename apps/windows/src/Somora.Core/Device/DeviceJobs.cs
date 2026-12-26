using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Somora.Core.Platform;

namespace Somora.Core;

/// <summary>Commands that run on without anyone waiting for them, also when the
/// line breaks or the app quits. Each has a session of its own, so that
/// stopping one reaches everything it started.</summary>
/// <param name="records">What is known about each; a folder of the app.</param>
/// <param name="output">Their output, for agents and the person to read.</param>
public sealed partial class DeviceJobs(string records, string output)
{
    public string Records { get; } = records;
    public string Output { get; } = output;

    /// <param name="Session">Last and with a default: without one it is left out of the file,
    /// and only so the file can be read again.</param>
    /// <param name="Born">When that process began, or the number could be another's by now.</param>
    public sealed record Record(string Id, string Command, string Agent, DateTimeOffset Started, int Pid, long Born, string? Session = null);

    public sealed record Started(int Pid, string OutFile, string ErrFile);
    public sealed record State(bool Alive, [property: JsonPropertyName("exit_code")] int? ExitCode);
    /// <summary>A state as the server gets it. The clocks of two machines differ:
    /// it is told how long ago the end was, not when.</summary>
    public sealed record Report(bool Alive, [property: JsonPropertyName("exit_code")] int? ExitCode, long? EndedAgoMs);
    public sealed record TailEnd(bool Truncated, string OutFile, string ErrFile);

    [GeneratedRegex(@"\A[A-Za-z0-9_-]{1,80}\z")]
    private static partial Regex Name { get; }

    private static IBackgroundProcesses Processes => DevicePlatform.Current.Background;

    /// <param name="check">Throws when it is no longer wanted.</param>
    public Started Start(string id, string command, string? folder, string agent, string? session, Action? check = null)
    {
        if (!Name.IsMatch(id)) throw new DeviceFailure("bad-request", "Not a name for a background command.");
        // Its output may be gone already, what is known about it is not.
        if (Find(id) is not null) throw new DeviceFailure("bad-request", "There is a background command of this name already.");
        foreach (var place in new[] { Records, Output }) DevicePlatform.Current.Storage.MakeFolder(place);
        folder ??= DeviceInfo.HomeFolder;
        DeviceCommand.CheckFolder(folder);
        var plan = new BackgroundPlan(command, folder, OutFile(id), ErrFile(id), PathOf(id, "exit"), DeviceCommand.Environment(terminal: false));
        // Last of all: until here the system may have asked about the folder.
        check?.Invoke();
        var pid = Processes.Start(plan);
        try
        {
            var record = new Record(id, command, agent, DateTimeOffset.UtcNow, pid, Processes.Find(pid)?.Born ?? 0, session);
            var made = PathOf(id, "json.part");
            File.WriteAllBytes(made, Json.Bytes(record));
            File.Move(made, PathOf(id, "json"), overwrite: true);
        }
        catch
        {
            // Nobody could ever ask about it or stop it.
            Processes.Signal(pid, "KILL");
            throw;
        }
        return new Started(pid, plan.OutFile, plan.ErrFile);
    }

    public string Command(string id) => Get(id).Command;

    public State StateOf(string id)
    {
        var record = Get(id);
        return ExitCode(id) is { } code ? new State(false, code) : new State(IsAlive(record), null);
    }

    private int? ExitCode(string id)
    {
        try { return int.TryParse(File.ReadAllText(PathOf(id, "exit")).Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var code) ? code : null; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    public Report ReportOf(string id)
    {
        var state = StateOf(id);
        // For a file that is not there .NET answers with the year 1601.
        var written = state.ExitCode is null ? null : new FileInfo(PathOf(id, "exit")) is { Exists: true } file ? file.LastWriteTimeUtc : (DateTime?)null;
        return new Report(state.Alive, state.ExitCode, written is { } at ? Math.Max(0, (long)(DateTime.UtcNow - at).TotalMilliseconds) : null);
    }

    /// <summary>The end of both outputs, piece by piece.</summary>
    public async Task<TailEnd> Tail(string id, long most, Func<byte, ReadOnlyMemory<byte>, Task> pass)
    {
        _ = Get(id);
        var isCut = false;
        foreach (var (channel, path) in new[] { (DeviceProtocol.Channel.Output, OutFile(id)), (DeviceProtocol.Channel.Errors, ErrFile(id)) })
        {
            FileStream file;
            // Agents may remove them when they are done with them.
            try { file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { continue; }
            await using (file)
            {
                var size = file.Length;
                var from = Math.Max(0, size - Math.Max(0, most));
                isCut = isCut || from > 0;
                file.Seek(from, SeekOrigin.Begin);
                var left = size - from;
                while (left > 0)
                {
                    var piece = new byte[(int)Math.Min(left, DeviceProtocol.Piece)];
                    var count = await file.ReadAsync(piece).ConfigureAwait(false);
                    if (count == 0) break;
                    await pass(channel, piece.AsMemory(0, count)).ConfigureAwait(false);
                    left -= count;
                }
            }
        }
        return new TailEnd(isCut, OutFile(id), ErrFile(id));
    }

    /// <summary>False when there is nothing left to signal.</summary>
    public bool Signal(string id, string name)
    {
        if (name is not ("TERM" or "KILL" or "INT" or "HUP")) throw new DeviceFailure("bad-request", $"Not a signal: {name}");
        var record = Get(id);
        return HasLeft(record) && Processes.Signal(record.Pid, name);
    }

    /// <summary>The person ends it. Its agent reads that in what came out, or it
    /// would just start it again.</summary>
    public async Task StopForPerson(string id, TimeSpan? patience = null)
    {
        var record = Get(id);
        if (!Signal(id, "TERM")) return;
        try
        {
            await using var file = new FileStream(ErrFile(id), FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
            file.Seek(0, SeekOrigin.End);
            await file.WriteAsync(Encoding.UTF8.GetBytes("\n[somora] The person at this PC stopped this command.\n")).ConfigureAwait(false);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        // The command may be gone and something it started deaf to this.
        var end = DateTimeOffset.UtcNow + (patience ?? TimeSpan.FromSeconds(5));
        while (HasLeft(record))
        {
            if (DateTimeOffset.UtcNow > end)
            {
                Processes.Signal(record.Pid, "KILL");
                return;
            }
            await Task.Delay(100).ConfigureAwait(false);
        }
    }

    /// <summary>What still runs, oldest first, also when only something the command
    /// started is left of it. What has ended is put aside, so that
    /// this stays quick however many there were.</summary>
    public IReadOnlyList<Record> Running()
    {
        if (!Directory.Exists(Records)) return [];
        var living = new List<Record>();
        foreach (var record in Directory.EnumerateFiles(Records, "*.json").Select(f => Find(Path.GetFileNameWithoutExtension(f))).OfType<Record>().ToList())
        {
            if (HasLeft(record))
            {
                living.Add(record);
                continue;
            }
            try
            {
                Directory.CreateDirectory(EndedFolder);
                File.Move(PathOf(record.Id, "json"), EndedFile(record.Id));
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
        return [.. living.OrderBy(r => r.Started)];
    }

    // MARK: Files

    private string EndedFolder => Path.Combine(Records, "Ended");
    private string EndedFile(string id) => Path.Combine(EndedFolder, $"{id}.json");
    private string PathOf(string id, string end) => Path.Combine(Records, $"{id}.{end}");
    private string OutFile(string id) => Path.Combine(Output, $"{id}.out");
    private string ErrFile(string id) => Path.Combine(Output, $"{id}.err");

    private Record Get(string id) => Find(id) ?? throw new DeviceFailure("no-job", "No such background command.");

    private Record? Find(string id)
    {
        if (!Name.IsMatch(id)) return null;
        foreach (var path in new[] { PathOf(id, "json"), EndedFile(id) })
        {
            byte[] data;
            try { data = File.ReadAllBytes(path); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { continue; }
            try { return JsonSerializer.Deserialize<Record>(data, Json.Options); } catch (JsonException) { return null; }
        }
        return null;
    }

    // MARK: Processes

    private static bool IsAlive(Record record) => Processes.Find(record.Pid) is { IsAlive: true } found && found.Born == record.Born;

    /// <summary>The command or anything it started that stayed with it.</summary>
    private static bool HasLeft(Record record)
    {
        if (IsAlive(record)) return true;
        // The number is not given away while the group lives. With another
        // process, or from before the machine started, it is not this one.
        if (Processes.Find(record.Pid) is { } other && other.Born != record.Born) return false;
        return record.Started > DeviceInfo.StartOfMachine && Processes.GroupLives(record.Pid);
    }
}

/// <summary>tmux on this machine, for the sessions agents keep here.</summary>
public static class DeviceTmux
{
    public sealed record Session(string Name, string Agent)
    {
        public string Id => Name;
    }

    public static string? Program => DevicePlatform.Current.Tmux.Program;

    /// <summary>The sessions agents started, as somora marks them. The person's own
    /// are not among them.</summary>
    public static async Task<IReadOnlyList<Session>> Sessions() =>
        Program is { } program ? Parse(await Output(program, ["list-sessions", "-F", "#{session_name}\t#{@somora}"]).ConfigureAwait(false)) : [];

    public static IReadOnlyList<Session> Parse(string text) =>
        [.. text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(l => l.Split('\t')).Where(p => p.Length == 2 && p[0].Length > 0 && p[1].Length > 0).Select(p => new Session(p[0], p[1]))];

    public static async Task End(Session session)
    {
        if (Program is { } program) await Output(program, ["kill-session", "-t", $"={session.Name}"]).ConfigureAwait(false);
    }

    private static async Task<string> Output(string program, IReadOnlyList<string> arguments)
    {
        using var text = new MemoryStream();
        try
        {
            await new DeviceCommand(program, ["-u", .. arguments], DeviceInfo.RootFolder, timeout: 5_000).Run((channel, data) =>
            {
                if (channel == DeviceProtocol.Channel.Output) lock (text) text.Write(data.Span);
                return Task.CompletedTask;
            }).ConfigureAwait(false);
        }
        catch (DeviceFailure) { }
        lock (text) return Encoding.UTF8.GetString(text.ToArray());
    }
}
