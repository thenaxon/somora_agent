using System.Text.RegularExpressions;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Somora.App;

internal static partial class NewSession
{
    [GeneratedRegex(@"\s+")]
    private static partial Regex Space { get; }

    /// <summary>Asks for an agent and a name.</summary>
    public static async Task<(string Agent, string Name)?> Ask(WebWindow window, IReadOnlyList<AgentInfo> agents, string? preselected)
    {
        var names = agents.Select(a => a.Name).ToList();
        var choice = new ComboBox { ItemsSource = names, SelectedIndex = Math.Max(0, names.IndexOf(preselected ?? "")), HorizontalAlignment = HorizontalAlignment.Stretch };
        var name = new TextBox { PlaceholderText = "Name", IsSpellCheckEnabled = false };
        name.Loaded += (_, _) => name.Focus(FocusState.Programmatic);
        var content = new StackPanel { Spacing = 10, Width = 260, Children = { new TextBlock { Text = "Letters, digits, - and _." }, choice, name } };
        if (await window.Ask("New session", content, "Create", "Cancel") != 0 || choice.SelectedItem is not string agent) return null;
        // A space is what people type between words.
        var slug = Space.Replace(name.Text.Trim(), "-");
        return slug.Length == 0 ? null : (agent, slug);
    }
}
