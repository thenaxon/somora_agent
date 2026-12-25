using Somora.Core;

namespace Somora.App;

/// <summary>Owns the windows. TODO(phase 3): chats and files in windows of their own;
/// so far there is the desktop.</summary>
internal sealed class WindowCoordinator(Uri server)
{
    public Action OnRetry { get; set; } = () => { };
    public Action OnConnect { get; set; } = () => { };
    public Action OnQuit { get; set; } = () => { };
    public Action OnClosed { get; set; } = () => { };

    public WebWindow? Desktop { get; private set; }
    public bool HasWindows => Desktop is not null;

    private LoginCookie? cookie;
    private bool isSignedIn;
    private string? problem;

    public void ShowDesktop()
    {
        if (Desktop is null)
        {
            var window = new WebWindow(server, this);
            Desktop = window;
            if (isSignedIn) _ = window.Load(cookie);
            else if (problem is not null) window.ShowOffline(problem);
        }
        Desktop.Activate();
    }

    public void CloseAll() => Desktop?.Close();

    // Connection

    public async Task SignedIn(LoginCookie? given)
    {
        cookie = given;
        isSignedIn = true;
        problem = null;
        if (Desktop is { IsLoaded: false } window) await window.Load(given);
    }

    /// <summary>The server does not answer. Pages that were loaded stay: they connect
    /// again by themselves.</summary>
    public void IsOffline(string text)
    {
        problem = text;
        if (Desktop is { IsLoaded: false } window) window.ShowOffline(text);
    }

    // What a window asks for

    /// <summary>Only its kind is noted: a message can hold what was typed.</summary>
    public void Asks(PageMessage message) => Log.Write($"message from the page, not handled yet: {message.GetType().Name}");

    public void Retries(WebWindow window)
    {
        if (isSignedIn && problem is null) _ = window.Load(cookie);
        else OnRetry();
    }

    public void Closed()
    {
        Desktop = null;
        OnClosed();
    }
}
