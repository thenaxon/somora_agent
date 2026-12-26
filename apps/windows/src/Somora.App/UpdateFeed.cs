using System.ComponentModel;
using System.Xml;
using System.Xml.Linq;
using NetSparkleUpdater;
using NetSparkleUpdater.AppCastHandlers;
using NetSparkleUpdater.Downloaders;
using NetSparkleUpdater.Enums;
using NetSparkleUpdater.Interfaces;
using NetSparkleUpdater.SignatureVerifiers;

namespace Somora.App;

/// <summary>A version that can be had.</summary>
internal sealed record Update(string Version, Uri File, string Signature);

/// <summary>Why there is no update, in words for the person.</summary>
internal sealed class UpdateProblem(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>The list of versions and the files it names, through NetSparkle: a feed as Sparkle
/// has it on a Mac. The requests name the app's version and Windows, nothing else.</summary>
/// <param name="address">Of the feed; a file is for tests.</param>
/// <param name="publicKey">Ed25519, in base64. With one, the feed (`appcast.xml.signature` beside
/// it) and each file must be signed with it; without one, HTTPS is all that vouches for them.</param>
/// <param name="version">This app's.</param>
internal sealed class UpdateFeed(Uri address, string? publicKey, string version)
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(60);

    // Strict: a key that cannot be read must not count as none. And no key file: NetSparkle
    // would look for one in whatever folder the app was started in.
    private readonly Ed25519Checker checker = new(publicKey is null ? SecurityMode.UseIfPossible : SecurityMode.Strict, publicKey, publicKeyFile: null);
    private readonly ILogger log = new Quiet();

    /// <summary>The feed of this build, or the one given at the start.</summary>
    public static UpdateFeed? Make(Uri? given)
    {
#if DEBUG
        // As on a Mac: a debug build never looks by itself.
        if (given is null) return null;
#endif
        if ((given?.OriginalString ?? AppVersion.Setting("UpdateFeed")) is not { } text || !Uri.TryCreate(text, UriKind.Absolute, out var address)) return null;
        if (IsSafe(address, isTest: true)) return new(address, AppVersion.Setting("UpdatePublicKey"), AppVersion.Text);
        Log.Write("no updates: the feed has to come over HTTPS");
        return null;
    }

    /// <summary>What comes from it is run. Plain HTTP and files only from this PC, for tests.</summary>
    private static bool IsSafe(Uri address, bool isTest) => address.Scheme == Uri.UriSchemeHttps || (isTest && address.IsLoopback && (address.IsFile || address.Scheme == Uri.UriSchemeHttp));

    /// <summary>The newest version that is newer than this one and runs on this Windows.</summary>
    public async Task<Update?> Look(CancellationToken cancel = default)
    {
        var helper = new AppCastHelper();
        IAppCastDataDownloader reader = address.IsFile ? new LocalFileAppCastDownloader { UseLocalUriPath = true } : new Reader(log);
        helper.SetupAppCastHelper(reader, address.OriginalString, version, checker, log);
        string? text;
        try { text = await helper.DownloadAppCast().WaitAsync(Patience, cancel); }
        catch (TimeoutException) { text = null; }
        if (text is null) throw new UpdateProblem("An error occurred in retrieving update information. Please try again later.");
        try
        {
            var feed = await new XMLAppCastGenerator(log).DeserializeAppCastAsync(text);
            var minimums = Minimums(text);
            var installed = SemVerLike.Parse(version);
            foreach (var item in feed.Items) // the newest comes first
            {
                if (item.Version is not { Length: > 0 } offered || SemVerLike.Parse(offered).CompareTo(installed) <= 0) break;
                if (!item.IsWindowsUpdate || string.IsNullOrEmpty(item.DownloadLink) || !Uri.TryCreate(address, item.DownloadLink, out var file)) continue;
                if (Version.TryParse(minimums.GetValueOrDefault(offered), out var minimum) && Environment.OSVersion.Version < minimum) continue;
                if (!IsSafe(file, isTest: address.Scheme != Uri.UriSchemeHttps))
                {
                    Log.Write($"version {offered} is passed over: its file does not come over HTTPS");
                    continue;
                }
                return new(offered, file, item.DownloadSignature ?? "");
            }
            return null;
        }
        catch (XmlException e) { throw new UpdateProblem("An error occurred while parsing the update feed.", e); }
    }

    /// <summary>The Windows each version needs; NetSparkle does not read it.</summary>
    private static Dictionary<string, string> Minimums(string feed)
    {
        var sparkle = XMLAppCastGenerator.SparkleNamespace;
        var minimums = new Dictionary<string, string>();
        foreach (var item in XDocument.Parse(feed).Descendants("item"))
        {
            if (item.Element(sparkle + "version")?.Value is { } about && item.Element(sparkle + "minimumSystemVersion")?.Value is { } minimum) minimums[about] = minimum;
        }
        return minimums;
    }

    /// <summary>Gets the file and checks its signature.</summary>
    /// <param name="progress">How much is there, and of how much.</param>
    public async Task Download(Update update, string to, Action<long, long>? progress = null, CancellationToken cancel = default)
    {
        IUpdateDownloader downloader = update.File.IsFile ? new LocalFileDownloader(log) { UseLocalUriPath = true } : new Fetcher(log);
        var done = new TaskCompletionSource<AsyncCompletedEventArgs>(TaskCreationOptions.RunContinuationsAsynchronously);
        // It may tell of its end twice when it is cancelled; the first counts.
        downloader.DownloadFileCompleted += (_, e) => done.TrySetResult(e);
        downloader.DownloadProgressChanged += (_, e) => progress?.Invoke(e.BytesReceived, e.TotalBytesToReceive);
        AsyncCompletedEventArgs end;
        try
        {
            File.Delete(to);
            await using var stop = cancel.Register(downloader.CancelDownload);
            await downloader.DownloadFile(update.File, to).WaitAsync(cancel);
            end = await done.Task.WaitAsync(cancel);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { throw NotDownloaded(e); }
        finally { downloader.Dispose(); }
        cancel.ThrowIfCancellationRequested();
        if (end.Error is not null || end.Cancelled || !File.Exists(to)) throw NotDownloaded(end.Error);
        ValidationResult result;
        try { result = await Task.Run(() => checker.VerifySignatureOfFile(update.Signature, to), cancel); }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            Log.Write($"the update's signature was not checked: {e.Message}");
            result = ValidationResult.Invalid;
        }
        // "Unchecked" only comes without a key.
        if (result == ValidationResult.Valid || (publicKey is null && result == ValidationResult.Unchecked)) return;
        try { File.Delete(to); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        throw new UpdateProblem("The update is improperly signed and could not be validated. Please try again later or contact the app developer.");
    }

    private static UpdateProblem NotDownloaded(Exception? why) => new("An error occurred while downloading the update. Please try again later.", why);

    private static HttpClient Named(HttpClient client)
    {
        client.DefaultRequestHeaders.UserAgent.ParseAdd(AppVersion.UserAgent);
        return client;
    }

    private sealed class Reader(ILogger log) : WebRequestAppCastDataDownloader(log)
    {
        protected override HttpClient CreateHttpClient(HttpClientHandler? handler) => Named(base.CreateHttpClient(handler));
    }

    private sealed class Fetcher(ILogger log) : WebFileDownloader(log)
    {
        protected override HttpClient CreateHttpClient(HttpClientHandler? handler) => Named(base.CreateHttpClient(handler));
    }

    /// <summary>NetSparkle tells every step; only what went wrong is worth a line.</summary>
    private sealed class Quiet : ILogger
    {
        public void PrintMessage(string message, params object[]? arguments)
        {
            if (!message.Contains("rror", StringComparison.Ordinal) && !message.Contains("failed", StringComparison.Ordinal)) return;
            try { Log.Write($"updates: {(arguments is null ? message : string.Format(System.Globalization.CultureInfo.InvariantCulture, message, arguments))}"); }
            catch (FormatException) { Log.Write($"updates: {message}"); }
        }
    }
}
