namespace Somora.App;

/// <summary>What the markup compiler makes out of App.xaml, for the check on a machine
/// without Windows (CheckApp in Somora.App.csproj). Not part of the app.</summary>
public sealed partial class App
{
    private void InitializeComponent() => throw new PlatformNotSupportedException();

    private static void Main() { }
}
