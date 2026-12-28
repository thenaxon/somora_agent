using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Input;
using Somora.Core;
using Windows.System;

namespace Somora.App;

/// <summary>Asks for the server and its key.</summary>
internal sealed partial class ConnectWindow : SmallWindow
{
    private const double ContentWidth = 440;

    private readonly TextBox address = new() { Header = "Address", PlaceholderText = "http://somora.example:18737", IsSpellCheckEnabled = false };
    private readonly PasswordBox key = new() { Header = "Key" };
    private readonly TextBlock problem = Problem();
    private readonly ProgressRing busy = new() { Width = 16, Height = 16, IsActive = false };
    private readonly Button connect = new() { Content = "Connect" };
    private readonly Button installHere = new() { Content = "Install somora on this PC…" };
    private readonly StackPanel offer;
    private readonly StackPanel installing;
    /// <summary>Returns what went wrong, or null.</summary>
    private readonly Func<Uri, string, Task<string?>> signIn;
    /// <summary>Runs the installer and signs in once the server runs; returns what went wrong,
    /// or null.</summary>
    private readonly Func<Task<string?>> install;
    private string before;
    private bool isBusy;
    private bool isInstalling;

    public ConnectWindow(string given, string? problem, Func<Uri, string, Task<string?>> signIn, Func<Task<string?>> install) : base("somora")
    {
        this.signIn = signIn;
        this.install = install;
        before = given;

        address.Text = given;
        address.TextChanged += (_, _) =>
        {
            // Pasted, not typed: a key half typed is no key.
            var isPasted = address.Text.Length > before.Length + 1;
            before = address.Text;
            if (isPasted) TakeKeyFromLink();
            Update();
        };
        address.KeyDown += SubmitOnEnter;
        key.KeyDown += SubmitOnEnter;
        connect.Click += (_, _) => Submit();
        connect.Style = (Style)Application.Current.Resources["AccentButtonStyle"];

        var help = new TextBlock { TextWrapping = TextWrapping.Wrap, Opacity = 0.7 };
        help.Inlines.Add(new Run { Text = "On the server, " });
        help.Inlines.Add(new Run { Text = "somora key", FontWeight = FontWeights.Bold });
        help.Inlines.Add(new Run { Text = " shows the key. The link from " });
        help.Inlines.Add(new Run { Text = "somora key link", FontWeight = FontWeights.Bold });
        help.Inlines.Add(new Run { Text = " can be pasted as the address; it carries the key." });

        var submit = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Spacing = 10, Children = { busy, connect } };
        installHere.Click += (_, _) => InstallHere();
        offer = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 10,
            Children = { new TextBlock { Text = "No somora server yet?", Opacity = 0.7, VerticalAlignment = VerticalAlignment.Center }, installHere },
        };
        var waiting = new TextBlock { TextWrapping = TextWrapping.Wrap, Opacity = 0.7 };
        waiting.Inlines.Add(new Run { Text = "The installer runs in its own window. This window connects as soon as somora runs on this PC. Should the setup assistant end without starting it (no model chosen yet), run " });
        waiting.Inlines.Add(new Run { Text = "wsl -d somora", FontWeight = FontWeights.Bold });
        waiting.Inlines.Add(new Run { Text = " and then " });
        waiting.Inlines.Add(new Run { Text = "somora setup", FontWeight = FontWeights.Bold });
        waiting.Inlines.Add(new Run { Text = "." });
        installing = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, Children = { new ProgressRing { Width = 16, Height = 16, IsActive = true, VerticalAlignment = VerticalAlignment.Top }, waiting } };
        waiting.Width = ContentWidth - 48 - 26;
        var content = new StackPanel
        {
            Spacing = 14,
            Children = { new TextBlock { Text = "Connect to somora", FontSize = 22, FontWeight = FontWeights.Bold }, help, address, key, this.problem, submit, new Border { Height = 1, Background = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["DividerStrokeColorDefaultBrush"] }, offer, installing },
        };
        content.Loaded += (_, _) => (given.Length == 0 ? (Control)address : key).Focus(FocusState.Programmatic);
        Fill(content, ContentWidth);
        Show(this.problem, problem);
        Update();
    }

    private void Update()
    {
        busy.IsActive = isBusy;
        busy.Visibility = isBusy ? Visibility.Visible : Visibility.Collapsed;
        connect.IsEnabled = !isBusy && !isInstalling && ServerAddress.Parse(address.Text) is not null;
        installHere.IsEnabled = !isBusy;
        Show(offer, !isInstalling);
        Show(installing, isInstalling);
    }

    private async void InstallHere()
    {
        if (isBusy || isInstalling) return;
        try
        {
            var dialog = new ContentDialog
            {
                XamlRoot = Content.XamlRoot,
                Title = "Install somora on this PC?",
                Content = new TextBlock
                {
                    TextWrapping = TextWrapping.Wrap,
                    Text = "A window opens and sets somora up in WSL, a Linux that comes with Windows, in a distribution of its own named somora.\n\n" +
                        "Without WSL, Windows first asks for administrator rights and a restart. Then come Ubuntu (about 400 MB), the official installer with somora itself (about 1.6 GB) and a task that keeps it running after you sign in. At the end a setup assistant asks which models to use.\n\n" +
                        "Agents in it see neither Windows' programs nor its drives. To let them use this PC, choose Use This PC with Agents afterwards.",
                },
                PrimaryButtonText = "Open Installer",
                CloseButtonText = "Cancel",
                DefaultButton = ContentDialogButton.Primary,
            };
            if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
        }
        catch (Exception e)
        {
            Log.Write($"install dialog: {e.Message}");
            return;
        }
        isInstalling = true;
        Show(problem, null);
        Update();
        var wrong = await install();
        if (IsClosed) return;
        isInstalling = false;
        Show(problem, wrong);
        Update();
    }

    private void TakeKeyFromLink()
    {
        if (ServerAddress.Parse(address.Text) is not { Key: { } given } link) return;
        address.Text = before = link.Url.OriginalString;
        key.Password = given;
    }

    private void SubmitOnEnter(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter) return;
        e.Handled = true;
        if (connect.IsEnabled) Submit();
    }

    private async void Submit()
    {
        TakeKeyFromLink();
        if (isBusy || ServerAddress.Parse(address.Text)?.Url is not { } server) return;
        isBusy = true;
        Update();
        var wrong = await signIn(server, key.Password.Trim());
        // Without a problem this window is closed by now.
        if (wrong is null || IsClosed) return;
        isBusy = false;
        Show(problem, wrong);
        Update();
    }
}
