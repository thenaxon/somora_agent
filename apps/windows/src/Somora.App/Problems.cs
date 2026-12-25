using System.Net.Http;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Text.Json;

namespace Somora.App;

/// <summary>What went wrong with a connection, in the words macOS has for it. Those
/// of .NET and WebView2 differ, name sockets, and come in the system's language.</summary>
internal static class Problems
{
    public const string CannotConnect = "Could not connect to the server.";
    public const string NoSuchHost = "A server with the specified hostname could not be found.";
    public const string TimedOut = "The request timed out.";
    public const string Lost = "The network connection was lost.";
    public const string Offline = "The Internet connection appears to be offline.";
    public const string NotSecure = "An SSL error has occurred and a secure connection to the server cannot be made.";
    public const string BadResponse = "There was a bad response from the server.";
    public const string BadData = "The data couldn’t be read because it isn’t in the correct format.";
    public const string Unknown = "unknown error";

    public static string Text(Exception problem)
    {
        for (var e = problem; e is not null; e = e.InnerException)
        {
            switch (e)
            {
                case TimeoutException: return TimedOut;
                case AuthenticationException: return NotSecure;
                case JsonException: return BadData;
                case SocketException socket: return Text(socket.SocketErrorCode);
            }
        }
        return problem switch
        {
            HttpRequestException { HttpRequestError: var error } => Text(error),
            HttpIOException { HttpRequestError: var error } => Text(error),
            _ => problem.Message,
        };
    }

    private static string Text(SocketError error) => error switch
    {
        SocketError.HostNotFound or SocketError.NoData or SocketError.TryAgain or SocketError.NoRecovery => NoSuchHost,
        SocketError.TimedOut => TimedOut,
        SocketError.NetworkDown or SocketError.NetworkUnreachable => Offline,
        SocketError.ConnectionReset or SocketError.ConnectionAborted => Lost,
        _ => CannotConnect,
    };

    private static string Text(HttpRequestError error) => error switch
    {
        HttpRequestError.NameResolutionError => NoSuchHost,
        HttpRequestError.SecureConnectionError => NotSecure,
        HttpRequestError.ResponseEnded => Lost,
        HttpRequestError.ConnectionError or HttpRequestError.ProxyTunnelError => CannotConnect,
        _ => BadResponse,
    };
}
