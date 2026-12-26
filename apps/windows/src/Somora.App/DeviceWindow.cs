using System.Globalization;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Somora.Core;

namespace Somora.App;

/// <summary>Use This PC with Agents.</summary>
internal sealed partial class DeviceWindow : SmallWindow
{
    private const double ContentWidth = 460;

    private readonly Device device;
    private readonly Func<bool> stopKeyWorks;
    private readonly DispatcherQueueTimer looking;

    private readonly TextBlock heading = new() { TextWrapping = TextWrapping.Wrap };
    private readonly TextBlock about = Quiet(14);
    private readonly TextBlock state = new() { TextWrapping = TextWrapping.Wrap };
    private readonly TextBox name = new() { Header = "Name", IsSpellCheckEnabled = false, Text = ThisMac.SuggestedName(ThisMac.ComputerName) };
    private readonly TextBox description = new() { Header = "Description", PlaceholderText = "What agents should know about it" };
    private readonly Dictionary<AgentLevel, RadioButton> levels = [];
    // Always the same height, or what is below would move under the pointer.
    private readonly TextBlock explanation = Quiet(13);
    private readonly TextBlock stopKey = Quiet(12);
    private readonly ProgressRing busy = new() { Width = 16, Height = 16 };
    private readonly Button pair = new() { Content = "Use This PC" };
    private readonly Button pause = new();
    private readonly Button leave = new() { Content = "Stop Using This PC…", HorizontalAlignment = HorizontalAlignment.Right };
    private readonly StackPanel pairRow;
    private readonly Grid pairedRow;
    private readonly StackPanel left;
    private readonly StackPanel rows = new() { Spacing = 6 };
    private readonly TextBlock problem = Problem();

    private Device.Left? shownLeft;
    private AgentLevel chosen = AgentLevel.Nothing;
    private string? wrong;
    private bool isBusy;

    public DeviceWindow(Device device, Func<bool> stopKeyWorks) : base("This PC")
    {
        this.device = device;
        this.stopKeyWorks = stopKeyWorks;

        var choices = new StackPanel { Children = { new TextBlock { Text = "Agents may use", FontWeight = FontWeights.SemiBold } } };
        foreach (var level in AgentLevels.All)
        {
            var choice = new RadioButton { Content = level.Title(), GroupName = "level" };
            choice.Checked += (_, _) => Choose(level);
            levels[level] = choice;
            choices.Children.Add(choice);
        }
        explanation.MinHeight = 38;
        choices.Children.Add(explanation);

        pair.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        pair.Click += (_, _) => Pair();
        name.TextChanged += (_, _) => Update();
        pause.Click += (_, _) => { if (device.Pairing is { } pairing) device.Set(isPaused: !pairing.IsPaused); };
        leave.Click += (_, _) => Leave();
        pairRow = new() { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Spacing = 10, Children = { busy, pair } };
        pairedRow = new() { Children = { pause, leave } };

        var going = Quiet(13);
        going.Text = "Started by agents. This goes on while access is paused and after the app has quit.";
        left = new()
        {
            Spacing = 8,
            Children =
            {
                new Border { Height = 1, Opacity = 0.2, Background = new SolidColorBrush(Microsoft.UI.Colors.Gray) },
                new TextBlock { Text = "Running in the background", FontWeight = FontWeights.SemiBold },
                going,
                new ScrollViewer { Content = rows, MaxHeight = 200 },
            },
        };
        stopKey.Text = "Ctrl+Alt+End pauses agents at once, whatever program is in front.";

        Fill(new StackPanel { Spacing = 16, Children = { heading, about, state, name, description, choices, stopKey, pairRow, pairedRow, left, problem } }, ContentWidth);

        device.Changed += Update;
        looking = DispatcherQueue.CreateTimer();
        looking.Interval = TimeSpan.FromSeconds(3);
        looking.Tick += (_, _) => _ = device.LookForLeft();
        looking.Start();
        Closed += (_, _) =>
        {
            looking.Stop();
            device.Changed -= Update;
        };
        Update();
        _ = device.LookForLeft();
    }

    private static TextBlock Quiet(double size) => new() { TextWrapping = TextWrapping.Wrap, Opacity = 0.7, FontSize = size };

    private static void Write(TextBlock block, params (string Text, bool IsBold)[] parts)
    {
        block.Inlines.Clear();
        foreach (var (text, isBold) in parts) block.Inlines.Add(new Run { Text = text, FontWeight = isBold ? FontWeights.Bold : FontWeights.Normal });
    }

    private void Update()
    {
        if (IsClosed) return;
        var pairing = device.Pairing;
        if (pairing is null)
        {
            Write(heading, ("Use This PC with Agents", true));
            heading.FontSize = 22;
            Write(about, ("Your agents on ", false), (device.Server.Host, true), (" can then work on this PC while the app is open. It holds for all of them, until you change it here.", false));
        }
        else
        {
            Write(heading, ("Agents know this PC as ", false), (pairing.Name, true));
            heading.FontSize = 18;
            state.Text = device.Text(pairing);
            var isOpen = device.Status is Device.State.Connected && !pairing.IsPaused;
            if (isOpen) state.Foreground = new SolidColorBrush(Windows.UI.Color.FromArgb(255, 48, 164, 108));
            else state.ClearValue(TextBlock.ForegroundProperty);
            state.Opacity = isOpen ? 1 : 0.7;
            pause.Content = pairing.IsPaused ? "Allow Agent Access Again" : "Pause Agent Access";
            chosen = pairing.Level();
        }
        levels[chosen].IsChecked = true;
        explanation.Text = chosen.Explanation();
        Show(about, pairing is null);
        Show(state, pairing is not null);
        Show(name, pairing is null);
        Show(description, pairing is null);
        Show(pairRow, pairing is null);
        Show(pairedRow, pairing is not null);
        Show(stopKey, device.NeedsStopKey && stopKeyWorks());
        busy.IsActive = isBusy;
        Show(busy, isBusy);
        pair.IsEnabled = !isBusy && ThisMac.IsName(name.Text);
        leave.IsEnabled = !isBusy;
        ShowLeft();
        Show(problem, wrong ?? device.Problem);
    }

    private void Choose(AgentLevel level)
    {
        if (level == chosen) return;
        chosen = level;
        if (device.Pairing is null) Update();
        else device.Set(level);
    }

    /// <summary>What agents started and nobody waits for. It is not touched by a pause, so
    /// this is the place to see and end it.</summary>
    private void ShowLeft()
    {
        if (device.Remaining == shownLeft) return;
        shownLeft = device.Remaining;
        rows.Children.Clear();
        foreach (var job in shownLeft.Jobs) rows.Children.Add(Row(job.Command, $"{job.Agent}, since {Since(job.Started)}", "\uE713", () => device.End(job)));
        foreach (var session in shownLeft.Sessions) rows.Children.Add(Row(session.Name, $"{session.Agent}, tmux session", "\uE756", () => device.End(session)));
        Show(left, !shownLeft.IsEmpty);
    }

    private static string Since(DateTimeOffset started)
    {
        var at = started.LocalDateTime;
        return at.ToString(at.Date == DateTime.Today ? "t" : "g", CultureInfo.CurrentCulture);
    }

    private static Grid Row(string what, string who, string symbol, Func<Task> end)
    {
        var line = what.Split('\n', '\r').FirstOrDefault(l => l.Length > 0) ?? what;
        var command = new TextBlock { Text = line, FontFamily = new FontFamily("Consolas"), FontSize = 13, TextTrimming = TextTrimming.CharacterEllipsis };
        ToolTipService.SetToolTip(command, what);
        var texts = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Children = { command, Quiet(12) } };
        ((TextBlock)texts.Children[1]).Text = who;
        var stop = new Button { Content = "Stop", FontSize = 12, Padding = new Thickness(8, 3, 8, 4), Margin = new Thickness(8, 0, 12, 0) };
        AutomationProperties.SetName(stop, $"Stop {what}");
        stop.Click += async (_, _) =>
        {
            stop.IsEnabled = false;
            await end();
            // Still there: it could not be stopped.
            stop.IsEnabled = true;
        };
        var row = new Grid
        {
            MinHeight = 36,
            ColumnDefinitions = { new() { Width = new GridLength(28) }, new() { Width = new GridLength(1, GridUnitType.Star) }, new() { Width = GridLength.Auto } },
            Children = { new FontIcon { Glyph = symbol, FontSize = 14, Opacity = 0.7, HorizontalAlignment = HorizontalAlignment.Left }, texts, stop },
        };
        Grid.SetColumn(texts, 1);
        Grid.SetColumn(stop, 2);
        return row;
    }

    private async void Pair()
    {
        if (isBusy) return;
        isBusy = true;
        wrong = null;
        Update();
        try { await device.Pair(name.Text, chosen, description.Text.Trim()); }
        catch (Device.Refusal e)
        {
            wrong = e.Message;
            if (e.SuggestedName is { } other)
            {
                name.Text = other;
                wrong = $"{e.Message} \"{other}\" is free.";
            }
        }
        catch (Exception e)
        {
            Log.Write($"not paired: {e}");
            wrong = Problems.Text(e);
        }
        isBusy = false;
        Update();
    }

    private async void Leave()
    {
        try
        {
            var dialog = new ContentDialog
            {
                XamlRoot = Content.XamlRoot,
                Title = "Stop using this PC with agents?",
                Content = new TextBlock { TextWrapping = TextWrapping.Wrap, Text = $"Running commands end and {device.Server.Host} forgets this PC. Files and what runs in the background stay as they are. You can set it up again at any time." },
                PrimaryButtonText = "Stop Using This PC",
                CloseButtonText = "Cancel",
                DefaultButton = ContentDialogButton.Close,
            };
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || isBusy) return;
            isBusy = true;
            Update();
            wrong = await device.Unpair();
            chosen = AgentLevel.Nothing;
        }
        catch (Exception e)
        {
            Log.Write($"not ended: {e}");
            wrong = Problems.Text(e);
        }
        isBusy = false;
        Update();
    }
}
