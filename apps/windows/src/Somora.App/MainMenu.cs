using Microsoft.UI.Xaml.Controls;

namespace Somora.App;

/// <summary>What of the Mac app's menu is not in the tray, nor done by Windows or the
/// page. Windows has no menu outside the windows: the desktop has a row at its top, the
/// others a button in the title bar.</summary>
internal static class MainMenu
{
    public static MenuBar Make(Action newSession, Func<bool> hasAgents, Action close, Action reload)
    {
        var add = Item("New Session…", newSession);
        var file = new MenuBarItem { Title = "File", Items = { add, new MenuFlyoutSeparator(), Item("Close", close) } };
        // Neither the row nor its parts say when a menu opens; the pointer or
        // the focus gets there before.
        void Update() => add.IsEnabled = hasAgents();
        file.PointerEntered += (_, _) => Update();
        file.GettingFocus += (_, _) => Update();
        file.Tapped += (_, _) => Update();
        return new() { Items = { file, new MenuBarItem { Title = "View", Items = { Item("Reload", reload) } } } };
    }

    public static MenuFlyout More(Action newSession, Func<bool> hasAgents, Action reload)
    {
        var add = Item("New Session…", newSession);
        var menu = new MenuFlyout { Items = { add, Item("Reload", reload) } };
        menu.Opening += (_, _) => add.IsEnabled = hasAgents();
        return menu;
    }

    private static MenuFlyoutItem Item(string title, Action action)
    {
        var item = new MenuFlyoutItem { Text = title };
        item.Click += (_, _) => action();
        return item;
    }
}
