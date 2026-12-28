using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;

namespace Somora.App;

/// <summary>"Remove somora from this PC": the server that "Install somora on this PC…" set up
/// stops for good. Its files stay; deleting them is the person's step.</summary>
internal sealed partial class RemoveHereWindow : SmallWindow
{
    private readonly TextBlock problem = Problem();
    private readonly ProgressRing busy = new() { Width = 16, Height = 16, IsActive = false, Visibility = Visibility.Collapsed };
    private readonly Button remove = new() { Content = "Remove" };

    public RemoveHereWindow() : base("somora")
    {
        var text = new TextBlock { TextWrapping = TextWrapping.Wrap };
        text.Inlines.Add(new Run { Text = "The somora server in WSL stops and no longer starts when you sign in. Its files stay, with your agents' memory and sessions: " });
        text.Inlines.Add(new Run { Text = "Install somora on this PC…", FontWeight = FontWeights.Bold });
        text.Inlines.Add(new Run { Text = " brings it back as it was.\n\nTo delete everything, run " });
        text.Inlines.Add(new Run { Text = $"wsl --unregister {InstallHere.Distribution}", FontWeight = FontWeights.Bold });
        text.Inlines.Add(new Run { Text = " in PowerShell afterwards. That cannot be undone." });

        var cancel = new Button { Content = "Cancel" };
        cancel.Click += (_, _) => Close();
        remove.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        remove.Click += (_, _) => Remove();
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Spacing = 10, Children = { busy, cancel, remove } };
        var content = new StackPanel
        {
            Spacing = 14,
            Children = { new TextBlock { Text = "Remove somora from this PC?", FontSize = 22, FontWeight = FontWeights.Bold }, text, problem, buttons },
        };
        Fill(content, 440);
        Show(problem, null);
    }

    private async void Remove()
    {
        remove.IsEnabled = false;
        busy.IsActive = true;
        Show(busy, true);
        var wrong = await InstallHere.Remove();
        if (IsClosed) return;
        if (wrong is null)
        {
            Close();
            return;
        }
        Log.Write($"not removed: {wrong}");
        busy.IsActive = false;
        Show(busy, false);
        remove.IsEnabled = true;
        Show(problem, wrong);
    }
}
