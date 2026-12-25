using System.Diagnostics;
using Microsoft.UI.Text;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Markup;
using Microsoft.UI.Xaml.Media;
using Somora.Core;
using Windows.Graphics;

namespace Somora.App;

/// <summary>What agents did on this PC.</summary>
internal sealed partial class ActivityWindow : Window
{
    /// <summary>A row; the texts are put in when it comes into view.</summary>
    private const string Columns = """<Grid.ColumnDefinitions><ColumnDefinition Width="150"/><ColumnDefinition Width="130"/><ColumnDefinition Width="80"/><ColumnDefinition Width="*"/><ColumnDefinition Width="170"/></Grid.ColumnDefinitions>""";
    private const string Row = $"""
        <DataTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"><Grid ColumnSpacing="12">{Columns}
        <TextBlock TextTrimming="CharacterEllipsis"/>
        <TextBlock Grid.Column="1" TextTrimming="CharacterEllipsis"/>
        <TextBlock Grid.Column="2" TextTrimming="CharacterEllipsis"/>
        <TextBlock Grid.Column="3" TextTrimming="CharacterEllipsis" FontFamily="Consolas"/>
        <TextBlock Grid.Column="4" TextTrimming="CharacterEllipsis"/>
        </Grid></DataTemplate>
        """;
    private const string Head = $"""<Grid xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" ColumnSpacing="12" Padding="12,10,12,6">{Columns}</Grid>""";

    private readonly Device device;
    private readonly ListView list = new() { SelectionMode = ListViewSelectionMode.None, ItemTemplate = (DataTemplate)XamlReader.Load(Row) };
    private readonly Grid head = (Grid)XamlReader.Load(Head);
    private readonly StackPanel nothing;
    private readonly Button show = new() { Content = "Show in File Explorer", HorizontalAlignment = HorizontalAlignment.Right };
    private bool isClosed;
    private bool isReading;
    private bool isOld;

    public ActivityWindow(Device device)
    {
        this.device = device;
        Title = "Agent Activity on This PC";
        SystemBackdrop = new MicaBackdrop();
        AppWindow.SetIcon(WebWindow.IconPath);
        AppWindow.TitleBar.PreferredTheme = TitleBarTheme.UseDefaultAppMode;

        foreach (var (title, column) in new[] { "Time", "Agent", "Action", "Command or file", "Result" }.Select((t, i) => (t, i)))
        {
            var text = new TextBlock { Text = title, FontWeight = FontWeights.SemiBold };
            Grid.SetColumn(text, column);
            head.Children.Add(text);
        }
        list.ContainerContentChanging += (_, e) =>
        {
            if (e.InRecycleQueue || e.Item is not DeviceLog.Line line || e.ItemContainer.ContentTemplateRoot is not Grid row) return;
            e.ItemContainer.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            e.ItemContainer.Padding = new Thickness(12, 0, 12, 0);
            e.ItemContainer.MinHeight = 28;
            string[] texts = [line.Time, line.Who, line.Kind.Replace('-', ' '), DeviceLog.Shown(line.What), DeviceLog.Shown(line.Outcome)];
            for (var i = 0; i < texts.Length; i++)
            {
                var cell = (TextBlock)row.Children[i];
                cell.Text = texts[i];
                if (i >= 3) ToolTipService.SetToolTip(cell, texts[i]);
            }
            e.Handled = true;
        };
        nothing = new()
        {
            VerticalAlignment = VerticalAlignment.Center,
            HorizontalAlignment = HorizontalAlignment.Center,
            MaxWidth = 420,
            Spacing = 8,
            Children =
            {
                new TextBlock { Text = "Nothing yet", FontSize = 20, FontWeight = FontWeights.SemiBold, HorizontalAlignment = HorizontalAlignment.Center },
                new TextBlock { Text = "What agents do on this PC is written down here: who, when, which command or file, and how it ended.", TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center, Opacity = 0.7 },
            },
        };
        show.Click += (_, _) => ShowFile();
        var foot = new Grid
        {
            Padding = new Thickness(12, 8, 12, 8),
            Children = { new TextBlock { Text = "Contents of files and output of commands are not kept.", Opacity = 0.7, VerticalAlignment = VerticalAlignment.Center }, show },
        };
        var rows = new Grid
        {
            RowDefinitions = { new() { Height = GridLength.Auto }, new() { Height = new GridLength(1, GridUnitType.Star) }, new() { Height = GridLength.Auto } },
            Children = { head, list, nothing, foot },
        };
        Grid.SetRow(list, 1);
        Grid.SetRow(nothing, 1);
        Grid.SetRow(foot, 2);
        rows.Loaded += (_, _) => Place(rows.XamlRoot.RasterizationScale);
        Content = rows;

        device.Logged += Read;
        Closed += (_, _) =>
        {
            isClosed = true;
            device.Logged -= Read;
        };
        Read();
    }

    private bool isPlaced;
    private void Place(double scale)
    {
        if (isPlaced) return;
        isPlaced = true;
        var screen = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        var (width, height) = (Math.Min((int)(900 * scale), screen.Width), Math.Min((int)(460 * scale), screen.Height));
        AppWindow.MoveAndResize(new RectInt32(screen.X + (screen.Width - width) / 2, screen.Y + (screen.Height - height) / 2, width, height));
        if (AppWindow.Presenter is OverlappedPresenter presenter) (presenter.PreferredMinimumWidth, presenter.PreferredMinimumHeight) = ((int)(620 * scale), (int)(320 * scale));
    }

    /// <summary>The file may be long, and many lines may come at once.</summary>
    private async void Read()
    {
        isOld = true;
        if (isReading) return;
        isReading = true;
        try
        {
            while (isOld && !isClosed)
            {
                isOld = false;
                var lines = await Task.Run(() => device.Activity.Latest());
                if (isClosed) return;
                list.ItemsSource = lines;
                var isEmpty = lines.Count == 0;
                head.Visibility = list.Visibility = isEmpty ? Visibility.Collapsed : Visibility.Visible;
                nothing.Visibility = isEmpty ? Visibility.Visible : Visibility.Collapsed;
                show.IsEnabled = !isEmpty;
            }
        }
        catch (Exception e) { Log.Write($"the activity was not read: {e.Message}"); }
        finally { isReading = false; }
    }

    private void ShowFile()
    {
        var file = device.Activity.File();
        if (!File.Exists(file)) return;
        // Explorer has its own rule for quotes, so this is one text and no list.
        try { Process.Start(new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"), $"/select,\"{file}\"") { UseShellExecute = false })?.Dispose(); }
        catch (Exception e) { Log.Write($"Explorer did not start: {e.Message}"); }
    }
}
