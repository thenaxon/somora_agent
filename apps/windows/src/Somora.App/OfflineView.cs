using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Somora.App;

/// <summary>In place of a page that cannot be loaded.</summary>
internal static class OfflineView
{
    public static UIElement Make(Uri server, string problem, Action retry)
    {
        var again = new Button { Content = "Try again", HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 6, 0, 0), Style = (Style)Application.Current.Resources["AccentButtonStyle"] };
        again.Click += (_, _) => retry();
        // Enter tries again, as the default button does on a Mac.
        again.Loaded += (_, _) => again.Focus(FocusState.Programmatic);
        return new StackPanel
        {
            Padding = new Thickness(30),
            Spacing = 10,
            MaxWidth = 640,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
            Children =
            {
                // A network that is not connected, from the system's own symbols.
                new FontIcon { Glyph = "\uF384", FontSize = 34, Opacity = 0.7 },
                Line("somora does not answer", isTitle: true),
                Line(server.OriginalString, font: "Consolas"),
                Line(problem),
                again,
            },
        };
    }

    private static TextBlock Line(string text, bool isTitle = false, string? font = null)
    {
        var line = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center };
        if (isTitle) line.FontWeight = FontWeights.SemiBold;
        else line.Opacity = 0.7;
        if (font is not null) line.FontFamily = new FontFamily(font);
        return line;
    }
}
