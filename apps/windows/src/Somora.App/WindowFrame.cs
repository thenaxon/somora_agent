namespace Somora.App;

/// <summary>Where a window is, in the pixels of the screen.</summary>
/// <param name="IsMaximized">The rest then says where it goes from there.</param>
internal sealed record WindowFrame(int X, int Y, int Width, int Height, bool IsMaximized = false)
{
    /// <summary>The first time: large, but not all of the screen, and in its middle.</summary>
    /// <param name="screen">Without the taskbar.</param>
    /// <param name="scale">Pixels per point; 1.5 for 150 %.</param>
    public static WindowFrame Default(WindowFrame screen, double scale)
    {
        var width = (int)Math.Min(1440 * scale, screen.Width * 0.85);
        var height = (int)Math.Min(900 * scale, screen.Height * 0.85);
        return new(screen.X + (screen.Width - width) / 2, screen.Y + (screen.Height - height) / 2, width, height);
    }

    /// <summary>A new window: a little down and to the right of the one in front, else in
    /// the middle, and whole on the screen.</summary>
    public static WindowFrame Beside(WindowFrame? front, int width, int height, int step, WindowFrame screen)
    {
        width = Math.Min(width, screen.Width);
        height = Math.Min(height, screen.Height);
        var x = front is null ? screen.X + (screen.Width - width) / 2 : front.X + step;
        var y = front is null ? screen.Y + (screen.Height - height) / 2 : front.Y + step;
        return new(Math.Clamp(x, screen.X, screen.X + screen.Width - width), Math.Clamp(y, screen.Y, screen.Y + screen.Height - height), width, height);
    }

    /// <summary>Whether enough of it shows to take hold of. A screen may be gone since then.</summary>
    public bool IsOn(IEnumerable<WindowFrame> screens) =>
        Width > 80 && Height > 80 && screens.Any(s => X + 40 < s.X + s.Width && X + Width - 40 > s.X && Y + 40 < s.Y + s.Height && Y + Height - 40 > s.Y);
}
