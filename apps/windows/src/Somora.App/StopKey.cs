using System.Runtime.InteropServices;

namespace Somora.App;

/// <summary>Ctrl+Alt+End, whatever program is in front: pauses agent access. It only ever
/// stops; pressing it again lifts nothing. A shortcut of the system's own kind, which does
/// not read the keyboard.</summary>
/// <param name="window">Of this thread; it gets <see cref="Message"/>.</param>
internal sealed partial class StopKey(nint window)
{
    public const uint Message = 0x312; // WM_HOTKEY
    private const int Id = 1;

    /// <summary>Wanted, and no other program holds it.</summary>
    public bool Works { get; private set; }

    private bool isOn;
    public bool IsOn
    {
        get => isOn;
        set
        {
            if (value == isOn) return;
            isOn = value;
            if (value)
            {
                Works = RegisterHotKey(window, Id, 0x1 | 0x2 | 0x4000, 0x23); // MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_END
                // Pause in the menu still stops agents.
                if (!Works) Log.Write($"the stop shortcut is taken ({Marshal.GetLastPInvokeError()})");
            }
            else
            {
                if (Works) UnregisterHotKey(window, Id);
                Works = false;
            }
        }
    }

    [LibraryImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool RegisterHotKey(nint window, int id, uint modifiers, uint key);
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool UnregisterHotKey(nint window, int id);
}
