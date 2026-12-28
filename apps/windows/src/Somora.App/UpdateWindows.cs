using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Somora.App;

/// <summary>The windows of <see cref="Updates"/>, with Sparkle's texts.</summary>
internal sealed class UpdateWindows : IUpdateWindows
{
    private const string Title = "Software Update";
    private Window? open;

    public async Task<(bool Checks, bool Downloads)?> MayCheck()
    {
        var (button, isTicked) = await Ask(new(Title, "Check for updates automatically?",
            "Should somora automatically check for updates? You can always check for updates manually from the menu of somora's icon in the notification area.",
            ["Check Automatically", "Don’t Check"], "Automatically download and install updates", false));
        return button < 0 ? null : (button == 0, isTicked);
    }

    public async Task<(UpdateAnswer Answer, bool? Downloads)> Offer(string version, string have, bool isReady, bool? downloads)
    {
        var (button, isTicked) = await Ask(new(Title,
            isReady ? "A new version of somora is ready to install!" : "A new version of somora is available!",
            isReady ? $"somora {version} has been downloaded and is ready to use! Would you like to install it and relaunch somora now?"
                : $"somora {version} is now available—you have {have}. Would you like to download it now?",
            [isReady ? "Install and Relaunch" : "Install Update", isReady ? "Install on Quit" : "Remind Me Later", "Skip This Version"],
            downloads is null ? null : "Automatically download and install updates in the future", downloads == true));
        return (button switch { 0 => UpdateAnswer.Install, 2 => UpdateAnswer.Skip, _ => UpdateAnswer.Later }, button < 0 || downloads is null ? null : isTicked);
    }

    public IUpdateProgress Progress(string title)
    {
        var window = new ProgressWindow(title);
        Bring(window);
        return window;
    }

    public Task Tell(string title, string text) => Ask(new(Title, title, text, ["OK"]));

    public void BringForward()
    {
        if (open is not null) App.BringForward(open);
    }

    private Task<(int Button, bool IsTicked)> Ask(QuestionWindow window)
    {
        Bring(window);
        return window.Answer;
    }

    private void Bring(Window window)
    {
        open = window;
        window.Closed += (_, _) => { if (open == window) open = null; };
        App.BringForward(window);
    }
}

/// <summary>A question or a message of the app itself, which belongs to no other window.</summary>
internal sealed partial class QuestionWindow : SmallWindow
{
    private readonly TaskCompletionSource<(int Button, bool IsTicked)> answer = new();

    /// <summary>The place of the button; -1: closed.</summary>
    public Task<(int Button, bool IsTicked)> Answer => answer.Task;

    /// <param name="buttons">The first is the usual one.</param>
    /// <param name="box">Something to tick.</param>
    public QuestionWindow(string title, string heading, string text, IReadOnlyList<string> buttons, string? box = null, bool isTicked = false) : base(title)
    {
        var content = new StackPanel
        {
            Spacing = 14,
            Children =
            {
                new TextBlock { Text = heading, FontSize = 18, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap },
                new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true },
            },
        };
        var tick = box is null ? null : new CheckBox { Content = new TextBlock { Text = box, TextWrapping = TextWrapping.Wrap }, IsChecked = isTicked };
        if (tick is not null) content.Children.Add(tick);
        var row = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Spacing = 10 };
        for (var i = buttons.Count - 1; i >= 0; i--)
        {
            var place = i;
            var button = new Button { Content = buttons[i] };
            button.Click += (_, _) =>
            {
                answer.TrySetResult((place, tick?.IsChecked == true));
                Close();
            };
            if (i == 0)
            {
                button.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
                button.Loaded += (_, _) => button.Focus(FocusState.Programmatic);
            }
            row.Children.Add(button);
        }
        content.Children.Add(row);
        Closed += (_, _) => answer.TrySetResult((-1, false));
        Fill(content, 500);
    }
}

/// <summary>How far an update is.</summary>
internal sealed partial class ProgressWindow : SmallWindow, IUpdateProgress
{
    private readonly CancellationTokenSource cancel = new();
    private readonly TaskCompletionSource<bool> ready = new();
    private readonly TextBlock state = new() { TextWrapping = TextWrapping.Wrap };
    private readonly ProgressBar bar = new() { IsIndeterminate = true, Maximum = 1 };
    // Always there, so that the window keeps its height.
    private readonly TextBlock detail = new() { Opacity = 0.7, FontSize = 12, Text = " " };
    private readonly Button button = new() { Content = "Cancel", HorizontalAlignment = HorizontalAlignment.Right };
    private bool isReady;

    public CancellationToken Cancelled { get; }

    public ProgressWindow(string title) : base("Software Update")
    {
        Cancelled = cancel.Token;
        state.Text = title;
        AutomationProperties.SetName(bar, title);
        button.Click += (_, _) =>
        {
            if (isReady) ready.TrySetResult(true);
            Close();
        };
        Closed += (_, _) =>
        {
            ready.TrySetResult(false);
            if (!isReady) cancel.Cancel();
        };
        Fill(new StackPanel { Spacing = 12, Children = { new TextBlock { Text = title, FontSize = 18, FontWeight = FontWeights.SemiBold }, state, bar, detail, button } }, 420);
        // "Checking for updates…" says it all.
        Show(state, null);
    }

    void IUpdateProgress.Show(string text, double? part, string? more)
    {
        if (IsClosed) return;
        Show(state, text);
        bar.IsIndeterminate = part is null;
        bar.Value = part ?? 0;
        detail.Text = more ?? " ";
    }

    public Task<bool> IsReady()
    {
        if (IsClosed) return Task.FromResult(false);
        isReady = true;
        button.Content = "Install and Relaunch";
        button.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        App.BringForward(this);
        return ready.Task;
    }

    public void Dispose()
    {
        if (!IsClosed) Close();
    }
}
