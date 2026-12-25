using Microsoft.UI.Xaml.Controls;

namespace Somora.App;

/// <summary>What of the Mac app's menu has something to do by now. Windows has no menu
/// outside the windows, so it is a row at the top of the desktop's.</summary>
internal static class MainMenu
{
    public static MenuBar Make(Action connect, Action reload, Action quit) => new()
    {
        Items =
        {
            new MenuBarItem { Title = "somora", Items = { Item("Connect to Server…", connect), new MenuFlyoutSeparator(), Item("Quit somora", quit) } },
            new MenuBarItem { Title = "View", Items = { Item("Reload", reload) } },
        },
    };

    private static MenuFlyoutItem Item(string title, Action action)
    {
        var item = new MenuFlyoutItem { Text = title };
        item.Click += (_, _) => action();
        return item;
    }
}
