using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Windows.Graphics;

namespace Somora.App;

/// <summary>A window of the app's own that is as large as what it says.</summary>
internal abstract partial class SmallWindow : Window
{
    private bool isPlaced;
    protected bool IsClosed { get; private set; }

    protected SmallWindow(string title)
    {
        Title = title;
        SystemBackdrop = new MicaBackdrop();
        AppWindow.SetIcon(WebWindow.IconPath);
        AppWindow.TitleBar.PreferredTheme = TitleBarTheme.UseDefaultAppMode;
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.IsResizable = false;
            presenter.IsMaximizable = false;
            presenter.IsMinimizable = false;
        }
        Closed += (_, _) => IsClosed = true;
    }

    protected void Fill(StackPanel content, double width)
    {
        content.Width = width;
        content.Padding = new Thickness(24);
        content.VerticalAlignment = VerticalAlignment.Top;
        content.SizeChanged += (_, e) => Fit(content, width, e.NewSize.Height);
        // Only scrolls when the screen is too low for it.
        Content = new ScrollViewer { Content = content };
    }

    private void Fit(FrameworkElement content, double width, double height)
    {
        if (IsClosed) return;
        var scale = content.XamlRoot.RasterizationScale;
        var screen = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        var frame = AppWindow.Size.Height - AppWindow.ClientSize.Height;
        AppWindow.ResizeClient(new SizeInt32((int)Math.Ceiling(width * scale), Math.Min((int)Math.Ceiling(height * scale), screen.Height - frame)));
        if (isPlaced) return;
        isPlaced = true;
        AppWindow.Move(new PointInt32(screen.X + (screen.Width - AppWindow.Size.Width) / 2, screen.Y + (screen.Height - AppWindow.Size.Height) / 2));
    }

    protected static TextBlock Problem() => new() { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, Foreground = new SolidColorBrush(Windows.UI.Color.FromArgb(255, 229, 72, 77)) };

    protected static void Show(TextBlock block, string? text)
    {
        block.Text = text ?? "";
        Show(block, !string.IsNullOrEmpty(text));
    }

    protected static void Show(UIElement element, bool isShown) => element.Visibility = isShown ? Visibility.Visible : Visibility.Collapsed;
}
