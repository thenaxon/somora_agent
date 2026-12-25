using Microsoft.UI.Text;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Somora.Core;
using Windows.Graphics;
using Windows.System;

namespace Somora.App;

/// <summary>Asks for the server and its key.</summary>
internal sealed partial class ConnectWindow : Window
{
    private const double ContentWidth = 440;

    private readonly TextBox address = new() { Header = "Address", PlaceholderText = "http://somora.example:18737", IsSpellCheckEnabled = false };
    private readonly PasswordBox key = new() { Header = "Key" };
    private readonly TextBlock problem = new() { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, Foreground = new SolidColorBrush(Windows.UI.Color.FromArgb(255, 229, 72, 77)) };
    private readonly ProgressRing busy = new() { Width = 16, Height = 16, IsActive = false };
    private readonly Button connect = new() { Content = "Connect" };
    /// <summary>Returns what went wrong, or null.</summary>
    private readonly Func<Uri, string, Task<string?>> signIn;
    private string before;
    private bool isBusy;
    private bool isPlaced;
    private bool isClosed;

    public ConnectWindow(string given, string? problem, Func<Uri, string, Task<string?>> signIn)
    {
        this.signIn = signIn;
        before = given;
        Title = "somora";
        SystemBackdrop = new MicaBackdrop();
        AppWindow.SetIcon(WebWindow.IconPath);
        AppWindow.TitleBar.PreferredTheme = TitleBarTheme.UseDefaultAppMode;
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.IsResizable = false;
            presenter.IsMaximizable = false;
            presenter.IsMinimizable = false;
        }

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
        var content = new StackPanel
        {
            Width = ContentWidth,
            Padding = new Thickness(24),
            Spacing = 14,
            VerticalAlignment = VerticalAlignment.Top,
            Children = { new TextBlock { Text = "Connect to somora", FontSize = 22, FontWeight = FontWeights.Bold }, help, address, key, this.problem, submit },
        };
        content.SizeChanged += (_, e) => Fit(content, e.NewSize.Height);
        content.Loaded += (_, _) => (given.Length == 0 ? (Control)address : key).Focus(FocusState.Programmatic);
        Content = new Grid { Children = { content } };
        Closed += (_, _) => isClosed = true;
        Show(problem);
        Update();
    }

    /// <summary>The window is as large as what it says.</summary>
    private void Fit(FrameworkElement content, double height)
    {
        var scale = content.XamlRoot.RasterizationScale;
        AppWindow.ResizeClient(new SizeInt32((int)Math.Ceiling(ContentWidth * scale), (int)Math.Ceiling(height * scale)));
        if (isPlaced) return;
        isPlaced = true;
        var screen = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        AppWindow.Move(new PointInt32(screen.X + (screen.Width - AppWindow.Size.Width) / 2, screen.Y + (screen.Height - AppWindow.Size.Height) / 2));
    }

    private void Show(string? text)
    {
        problem.Text = text ?? "";
        problem.Visibility = text is null ? Visibility.Collapsed : Visibility.Visible;
    }

    private void Update()
    {
        busy.IsActive = isBusy;
        busy.Visibility = isBusy ? Visibility.Visible : Visibility.Collapsed;
        connect.IsEnabled = !isBusy && ServerAddress.Parse(address.Text) is not null;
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
        if (wrong is null || isClosed) return;
        isBusy = false;
        Show(wrong);
        Update();
    }
}
