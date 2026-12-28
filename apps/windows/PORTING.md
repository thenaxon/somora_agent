# Porting notes

How `apps/macos/Sources/Core` became `src/Somora.Core` and
`apps/macos/Sources/Somora` becomes `src/Somora.App` and
`apps/macos/Sources/SomoraTerminal` became `src/Somora.Terminal`, and every place where
they differ on purpose. Names, wire format, limits, error codes and texts are
the Mac app's unless it says otherwise here.

## Files: Core

Paths are below `apps/macos/Sources/Core` and `apps/windows/src/Somora.Core`.

| Swift | C# | State |
|---|---|---|
| `Activity.swift` | `Activity.cs` | complete |
| `KeyFile.swift` | `KeyFile.cs` | complete |
| `PageMessage.swift` | `PageMessage.cs` | complete |
| `PrivateFile.swift` | `PrivateFile.cs`, `Platform/*/…PrivateStorage`, `…KeyProtection` | complete; Windows side not run yet |
| `ServerAddress.swift` | `ServerAddress.cs`, `UrlParts.cs` | complete |
| `ServerEvents.swift` | `ServerEvents.cs` | complete |
| `SingleView.swift` | `SingleView.cs`, `UrlParts.cs` | complete |
| `TerminalAccess.swift` | `TerminalAccess.cs`, `UrlParts.cs` | complete |
| `Device/DeviceProtocol.swift` | `Device/DeviceProtocol.cs` | complete; `DeviceFailure.system` is `FileSystemRefusal` and `Platform/Posix/Libc.cs` |
| `Device/Pairing.swift` | `Device/Pairing.cs` | complete |
| `Device/PrivateLine.swift` | `Device/PrivateLine.cs` | complete |
| `Device/DeviceLog.swift` | `Device/DeviceLog.cs` | complete |
| `Device/DeedRepeats.swift` | `Device/DeedRepeats.cs` | complete |
| `Device/DeviceFiles.swift` | `Device/DeviceFiles.cs`, `Platform/Posix/PosixFiles.cs`, `Platform/Windows/WindowsFiles.cs`, `WindowsPaths.cs` | complete; Windows side not run yet |
| `Device/DeviceCommand.swift` | `Device/DeviceCommand.cs`, `Platform/Posix/PosixProcesses.cs`, `Platform/Windows/WindowsProcesses.cs`, `WindowsShell.cs` | complete; Windows side not run yet |
| `Device/DeviceJobs.swift` | `Device/DeviceJobs.cs`, `Platform/Posix/PosixProcesses.cs`, `Platform/Windows/WindowsProcesses.cs`, `Background.cs` in the helper | complete; Windows side not run yet |
| `Device/DeviceHost.swift` | `Device/DeviceHost.cs`, `Device/DeviceInfo.cs` | complete |
| `Device/ScreenWords.swift` | `Device/ScreenWords.cs` | complete, see "Screen" |
| `Device/DeviceScreen.swift` | `Device/DeviceScreen.cs`, `Device/ScreenAccess.cs` (what crosses the line), `Platform/ScreenSystem.cs`, `Platform/Windows/WindowsScreen.cs` | complete but for macOS' rights; Windows side not run yet |
| `Device/DeviceHands.swift` | `Device/DeviceHands.cs` | complete; not run with a real screen yet |
| `Device/CuaDriver.swift` | `Device/CuaDriver.cs` | complete; not run with the real driver yet |

New here: `Json.cs` (JSON as Swift's coders do it), `Platform/DevicePlatform.cs`
(the interfaces, and which implementation counts), `Platform/HelperCommand.cs` (what the
app asks its helper for), `Device/Actor.cs` (Swift's `actor`, for the screen) and `Device/MachineNumber.cs` (see "This PC with agents").

## The Windows side

| Interface | On Windows |
|---|---|
| `IPrivateStorage` | ACL for the person alone |
| `IKeyProtection` | DPAPI for the person |
| `IMachineIdentity` | SMBIOS UUID, else MachineGuid; name, model, system; SSH folder `%ProgramData%\ssh` |
| `ITmux` | none, so no sessions and no `tmux` in `programs` |
| `IDeviceFileSystem` | system calls (`WindowsFiles.cs`) |
| `IShell` | Windows PowerShell |
| `IProcessStarter` | pipes or ConPTY, each program in a job object |
| `IBackgroundProcesses` | the helper around each command |
| `IScreenSystem` | who draws a window and with which rights, the person's input, what opens a file, JPEG (`WindowsScreen.cs`, `User.cs`) |

Nothing is missing. All of this was written on Linux, where it
compiles but cannot run. The tests marked `[WindowsFact]` check it; until they have passed
on Windows none of it is proven.

## Files: App

Paths are below `apps/macos/Sources/Somora` and `apps/windows/src/Somora.App`.

| Swift | C# | State |
|---|---|---|
| `main.swift`, `AppDelegate.swift` | `Program.cs`, `App.xaml`, `App.xaml.cs`, `Notices.cs` | `Program.cs` has the start and the one instance, `Announcer` in `Notices.cs` which reply or question becomes a notice |
| `LaunchOptions.swift` | `LaunchOptions.cs` | `--server`, `--key-file`, `--device`, and here `--feed` and `--remove`; `--self-check`: not planned yet |
| `Preferences.swift` | `Preferences.cs`, `WindowFrame.cs` | complete |
| `KeyStore.swift` | `KeyStore.cs`, `AppFolder.cs` | complete |
| `ServerClient.swift` | `ServerClient.cs`, `Problems.cs` | complete |
| `Monitor.swift` | `Monitor.cs` | complete |
| `WebWindow.swift` | `WebWindow.cs` | complete |
| `Bridge.swift` | `Bridge.cs` | complete |
| `WindowCoordinator.swift` | `WindowCoordinator.cs` | complete |
| `Panels.swift` | `ConnectWindow.cs`, `OfflineView.cs`, `NewSession.cs` | complete but for "Install somora on this Mac…" |
| `MainMenu.swift` | `MainMenu.cs` | new session, close, reload; see "The menu" |
| `MenuBarItem.swift` | `TrayMenu.cs` (what it says), `Tray.cs` (Windows' side) | complete |
| `Notifier.swift` | `Notices.cs` (contents, targets), `Notifier.cs` (Windows' side) | complete |
| `TerminalService.swift` | `TerminalService.cs`, `TerminalCommand.cs` (what is started) | complete |
| `Device.swift` | `Device.cs`, `DeviceLine.cs` | complete |
| `DeviceWindows.swift` | `DeviceWindow.cs`, `ActivityWindow.cs`, `SmallWindow.cs`, `AgentLevel.cs`, `OpenAtLogin.cs` | complete but for the rights of macOS (none here) |
| `StopKey.swift` | `StopKey.cs`, `Tray.cs` (gets the message) | complete |
| `Updates.swift` and what Sparkle does | `Updates.cs` (when to look and ask), `UpdateFeed.cs` (NetSparkle), `UpdateStore.cs` (what waits), `UpdateWindows.cs`, `Installing.cs` in the helper | complete; the windows and the registry not run yet |
| `InstallHere.swift` | – | none: the server does not install on Windows |
| `SelfCheck.swift` | – | open |

New here: `Log.cs` (the system's log on a Mac is `app.log` in the app's folder, started
anew each time, without contents), `WithoutMarkup.cs` (for the check on Linux),
`AppVersion.cs` and `Installed.cs` (what the installer left in the registry).

## Files: Scripts

| Mac | `apps/windows/scripts` | |
|---|---|---|
| `build.sh`, the packing in `notarize.sh` | `build.ps1`, `common.ps1` | also tests; the version comes from `Somora.App.csproj` |
| `appcast.sh` | `appcast.ps1` | signs only when there is a key; else the same feed |
| `signing.zsh`, `signing-setup.sh` | `signing.ps1` | signs when a certificate is named; there is none yet |
| `fetch-sparkle.sh`, `fetch-rg.sh`, `fetch-cua.sh` | NuGet, `FetchRipgrep` and `FetchCua` in `Somora.App.csproj` | |
| – | `installer.ps1`, `installer.iss` | a Mac app is only moved into Applications |

## Files: Terminal helper

Paths are below `apps/macos/Sources/SomoraTerminal` and `apps/windows/src/Somora.Terminal`.

| Swift | C# | State |
|---|---|---|
| `main.swift` | `Program.cs` | complete; also starts `Background.cs`, which a Mac does not need |
| `Handover.swift` | `Handover.cs`, `TerminalHandover.cs` in Core | complete |
| `RemoteTerminal.swift` | `RemoteTerminal.cs`, `ITerminal.cs`, `WindowsConsole.cs`, `KeyReader.cs` | complete; the console side not run yet |
| `LocalShell.swift` | `LocalShell.cs` | complete, not run yet |
| `LocalTerminal.swift` | – | none: Windows has no tmux |

## Deviations

### Forced by Windows or .NET

- **The app's folder is `ai.somora.windows`** (`DeviceFiles.Own`), not
  `ai.somora.mac`. Agents are kept out of every folder that begins with it, so the
  app has to store its keys and pairings in a folder named like this.
- **Secret files go through DPAPI on Windows** besides their ACL. On Linux they are
  plain JSON with 0600, as on the Mac.
- **No hint about System Settings with `EPERM`.** On a Mac the message adds that
  macOS keeps somora out and where to allow it. Neither is true elsewhere.
- **`uptime` and "started since the machine did"** come from
  `Environment.TickCount64` instead of `kern.boottime`.
- **A background job is matched with the start of the machine by `Started`**, not by
  `born`. `born` is only compared with itself, so each system can use its own unit.
- **Session keys, names and paths are compared byte by byte.** Swift treats two
  spellings of one letter (composed or not) as equal.
- **`Uri.OriginalString` is an address's text**, never `AbsoluteUri`. .NET adds a
  slash and drops a usual port. Keys and pairings are stored under the text, and
  `UrlParts` reads and builds addresses the way `URLComponents` does.
- **A host with signs that no host has** (a space) is refused. Swift encodes them and
  gets an address that leads nowhere.
- **`DeviceTmux.Program` also looks in `/usr/bin`** on Linux. The login shell falls
  back to `/bin/sh` there, not `/bin/zsh`.

### The app

- **Closing the last window leaves the app in the tray**, as it stays in the menu bar on
  a Mac. "Quit somora" is in the tray's menu only.
- **The X of a chat's window gives back what is typed.** On a Mac it only closes, and
  the text is lost. Here the desktop gets it, but does not open or come forward for it:
  "Close all windows" of the taskbar must leave everything closed. Without a desktop the
  text waits until the person opens one, and is lost with "Quit somora". When the desktop
  closes within 5 seconds after it got the text, the next one gets it again. Without
  anything typed the window just closes. While a file is being uploaded the first X says so and the window
  stays; a second one closes it. "Back to Desktop" always opens the chat there.
- **Keep on Top, Back to Desktop** are buttons in the title bar, as on a Mac, and only
  there. A third one, "More", holds what a Mac has in its menu bar.
- **Messages from a page are numbered**, `{id, message}`, and the app answers
  `{id, done}`: WebView2 has no replies. The page does not notice.
- **The page tells its background colour** (`{look}`, `Bridge.cs`) for the title bar,
  because WebView2 does not say it.
- **Windows with a store of their own** (plain HTTP) are private profiles named
  `window-1`, `window-2` and so on. The names are used again.
- **A draft is kept until a page has loaded with it.** The Mac app drops it at the first
  try, also when the server does not answer then.
- **One instance.** A second start brings the first one forward and ends; `--server` and
  `--key-file` of the second one have no effect.
- **Tray.** A click opens somora, a right click the menu; on a Mac both open the menu.
  The symbol cannot hold a number: a red dot says that an agent has something unread or
  a question, how many is in the tooltip and the menu. Grey means not connected. The
  menu also lists the chats in windows of their own, which are in the Mac's Window
  menu. Windows 11 puts new symbols behind the arrow; only the person can pin them.
- **"Open at Login"** is an entry under `Run` in the person's registry, on a Mac a login item.
  It counts as on when it names this very copy of the app and is not switched off in the
  Task Manager or the settings, which keep that in `StartupApproved`. Switching it on takes
  such a refusal back.
- **Notices** go through `AppNotificationManager`, which works without a package: the
  app registers its name and picture at each start. Not when it runs as administrator;
  `app.log` then says so. Windows takes 5 KB for a notice, so title and text are cut at
  200 and 600 signs and an address over 1500 is left out. macOS groups them by agent,
  Windows only by app. Nobody is asked for permission; Windows' settings have a switch.
- **The bridge leaves frames alone by itself**, because WebView2 runs the script there too.
- **What went wrong with a connection** is said in the words macOS has for it
  (`Problems.cs`), because .NET's are others. They are written from memory, not
  copied from a Mac. A bad certificate gets the general text about SSL.
- **The web view's store is in the app's folder** (`WebView2`), because it holds the login
  cookie. `preferences.json` is there too, in place of `UserDefaults`.
- **An answer has to be complete after 20 seconds.** On a Mac this counts the silence.
- **A page's alerts and questions, and choosing files**, are WebView2's own dialogs.
  Downloads ask where to, as on a Mac.
- **Permissions:** the microphone is granted to the server's pages and the camera
  refused, as on a Mac. What WebKit does not offer at all, WebView2 asks about.
- Between screens of different scale, places and sizes are kept in pixels.

### Updates

- **NetSparkle** ([NetSparkleUpdater](https://github.com/NetSparkleUpdater/NetSparkle), MIT)
  takes the place of Sparkle: it reads the same feed, compares versions, downloads and checks
  Ed25519 signatures. Its loop, its windows and its way to install are not used. It has windows
  for WPF, WinForms and Avalonia only, and on Windows it can only run an installer, through a
  command file in the temporary folder. What Sparkle does around it is in `Updates.cs`:
  the question at the second start, once a day, skipped versions, downloading by itself,
  installing on quit, and offering what waited for a week.
- **The zip is the update**, as on a Mac. It works the same for the installer's copy and for one
  out of the zip. Windows does not let go of the files of a running program, so the new
  version's `somora-terminal.exe` waits for the app to end, moves the old files aside and the new
  ones in, and moves everything back when a step fails (`Installing.cs`). What an older version had
  and the new one has not goes too, by `files.txt`, which the build writes.
- **An update waits while terminals are open or background commands run**, because
  they run in `somora-terminal.exe` in the app's folder. "Install and Relaunch" says so; with
  "Quit somora" it waits for the next time. On a Mac they do not matter.
- **"Install on quit" also happens at the next start**, before a window opens, when Windows was
  shut down with the app running. Hardly anybody quits a program in the tray. This is tried once;
  after a failure only quitting tries again, and the next start says what went wrong.
- **Signatures are optional until there is a key** (`UpdatePublicKey` in `Somora.App.csproj`). Until
  then HTTPS is all that vouches for an update, so the feed and the files must come over
  it. With a key both must be signed, and nothing else is taken. Sparkle writes the
  feed's signature into the feed; NetSparkle wants it beside it, as `appcast.xml.signature`, so
  the server has to serve that too.
- **A look that fails is not counted** as the day's one; the next try is half an hour later.
  Sparkle waits for the next day.
- **`--feed`** names another feed, in a release build too, to try an update. Plain HTTP and files
  only from this PC. A debug build never looks without it.
- **The user agent** is `somora-windows/<version> (Windows <v>; x64)`. Windows 11 calls itself 10.0
  as well; its builds begin at 22000.
- **After an update the app writes its version into Windows' list of apps** (`Installed.cs`), because
  the installer does not run then.

### This PC with agents

**Which machine this is**

- **The hardware number** is the UUID in the firmware's tables (SMBIOS), in the form Windows
  shows it. Boards without one of their own say only zeros or ones; one that begins with
  `00000000-` or `FFFFFFFF-` does not count, and `MachineGuid` of the registry is taken, then
  the computer's name. Other dummies that boards share, such as `03000200-0400-…`, are not
  known here. The hash is the Mac's (`ThisMac.Mark`).
- **It is read once and kept** in `machine.json` in the app's folder, before the server is
  asked, and stays after "Stop Using This PC". A new mainboard or firmware so does not make
  another machine of a paired PC. If it cannot be stored, pairing fails and says why.

**Files**

- **`..` is taken away before links are looked at**, because Windows does so. On a Mac it is
  the folder above the link's target. Every call here means the same file either way.
- **A path has to name a file or folder**, else the code is `bad-path`: `\\?\` and `\\.\`
  lead past the rules for names or to devices, and a second colon (`name:stream`) to
  contents that no listing shows. Names of devices, such as `NUL`, count as not there.
  `/` and `\` may be mixed, because the server joins paths with `/`.
- **The closed folder** is found by its real name, so also through short names (`AISOMO~1`),
  junctions, symbolic links, other letters and shares.
- **Codes are Node's, with the Mac's words**, whatever the language of Windows. A file that
  another program holds is `EBUSY`. Numbers without a counterpart are `E` and the number.
- **Modes are made up as Node does it**: 0666 or, read-only, 0444; folders and links 0777.
  Of permissions sent with a file only "nobody may write" is kept, as the read-only mark.
  A file that is replaced keeps its own ACL and marks (`ReplaceFile`).
- **Junctions count as links**, files that OneDrive holds as files.

**Commands**

- **`run` and the background use Windows PowerShell**, `powershell.exe -NoProfile -Command`,
  where the Mac app takes the person's login shell and `/bin/sh`. Every Windows has it;
  agents have to write PowerShell. A choice in the settings, such as Git Bash, is an idea
  for the pull request to somora. The execution policy stays as it is, so scripts in files
  may be refused (`npm` as `npm.ps1`; `npm.cmd` works).
- **Around the command** stand a line that turns the output to UTF-8 and one that ends with
  the exit code of the last program, which PowerShell otherwise makes 0 or 1 of. A last
  cmdlet that fails gives 1.
- **32,000 signs** are the most a command can have; more is refused with `E2BIG`.
- **A program and all it starts are in a job object**, in place of the process group.
  Ended from here the signal is `KILL`, by Control-C `INT`; there are no others.
- **Asking a program to end** is Control-C, sent by the helper, since only who shares the
  program's console can. A terminal is taken away, as when its window closes. What is left
  after a second is ended, as on a Mac. `TERM`, `INT` and `HUP` of a background command are
  all Control-C.
- **A terminal is ConPTY**, which draws the screen anew: the output has more control
  sequences than what the program wrote.

**Background commands**

- **The helper is around each one** (`somora-terminal.exe --background`). It writes down the
  exit code and stays as long as anything of the command is left, so the command is
  listed and can be stopped as a whole. Ended itself, it takes the rest with it. While one
  runs, `somora-terminal.exe` is in use: a build cannot replace it, and an update waits.
- **Where things are:** what is known about them in `Background` in the app's folder, their
  output in `%LOCALAPPDATA%\somora\Logs`, on a Mac `~/Library/Logs/somora`. Agents may read
  there. The activity is in `Activity` in the app's folder.

**The activity**

- **Paths are shown with `\`** in the tray, the window and the log, because the server joins them
  with `/`. Commands stay as they were given. Lines from before this stay as they are.
- **The window shows one `\`** where the log has two. The log doubles them, as on a Mac, so
  that `C:\new` does not look like a new line; on a Mac nobody notices, for want of
  backslashes.

**The line**

- **.NET asks the server by itself whether it is there**, every 10 seconds, and ends the line
  15 seconds after a question without an answer; a Mac does so every 25 seconds. There is
  no way to ask right after sleep. When this PC then has another address on the way to the
  server, the line is ended at once.
- **Nothing keeps Windows from slowing the app down**, as `beginActivity` does on a Mac.
- **`--device <name>`** works in debug builds only, as on a Mac.

**Windows and keys**

- **The stop shortcut is Ctrl+Alt+End**, on a Mac ⌃⌥⌘. Windows' key is mostly taken by Windows
  itself. A Mac has it only with the level for the screen; here it is on as soon as agents
  may use anything. Remote Desktop and Hyper-V take the same keys for Ctrl+Alt+Del while
  their window is in front, and on keyboards with AltGr, AltGr+End is the same. When another
  program holds it, `app.log` says so and the window does not mention it.
- **The tray's tooltip** says who is at work here, on a Mac the text beside the symbol.
- **ripgrep** is fetched by the build on Windows (`FetchRipgrep` in `Somora.App.csproj`),
  the version and checksum fixed, into `Tools/`, and lies as `rg.exe` with its license beside
  the app. A Mac has a script for it.

### Terminals

- **Alt is the Mac's Option:** a click with Alt held opens the terminal in the web
  desktop. The page decides that by itself (`inMacTerminal` in
  `web/src/components/Desktop.tsx` looks at `altKey`) and sends no message then. As on a
  Mac it does the same when the app answers that it could not open one.
- **A named pipe instead of a socket**, only for this person (`CurrentUserOnly`), with a
  name made anew at each start of the app. The key only goes through it, once per ticket
  and for 60 seconds, as on a Mac.
- **The pipe's name and the ticket are in a file**, `somora-….terminal` in the app's
  folder, written like the keys (ACL and DPAPI). On a Mac they are in a `.command` file
  that removes itself; here the helper removes it before it asks. They are not in the
  environment, because a running Windows Terminal need not pass that on. What helpers
  that never started left behind goes at the next start.
- **The helper is `somora-terminal.exe` beside `Somora.exe`**, on a Mac in
  `Contents/Helpers`. The reference in `Somora.App.csproj` makes the build put it there
  with its `.dll` and `.runtimeconfig.json`. If it is missing, terminals open in the web
  desktop.
- **Windows Terminal** is started as `wt.exe -w 0 new-tab <helper> <file>`: a tab in the
  window used last, or a new window. It is looked for in
  `%LOCALAPPDATA%\Microsoft\WindowsApps`, then in the PATH. When none starts, the helper
  gets a console window of its own (`--own-window`).
- **When it ends**, Windows Terminal closes the tab after code 0 and keeps it after
  another one; that is its own setting. A console window of its own closes at once, so
  there the helper waits for a key when it has something to say.
- **The room for a tmux session** (`ESC[8;…t`, once, up to the session's least size) is
  only asked for in a console window of its own. A tab shares its window, and whether
  Windows Terminal obeys was contradictory in what was found. The session still grows
  with the window; in one that is too small it is cut off until the person enlarges it.
- **Keys** are read as Windows' key events with VT input on, and sent as the bytes a Unix
  terminal sends. Control-Break does nothing.
- **Sizes** come as window-buffer events. Because a console window that only changes its
  height sends none, the size is also looked at every 250 ms. The server is told only
  of changes, and again after each new connection.
- **The cursor is stored before the second screen is left** (`ESC 7` before
  `ESC[?1049l`). Without a second screen the message about a lost connection could
  otherwise be written at the top, over what is there.
- **A shell on this PC** is started as a child, because Windows cannot replace a process:
  `pwsh.exe` from the PATH, else Windows PowerShell, else the command prompt.

There are no entries for terminals in the Mac's menus, so there are none here.

### The menu

| Mac | Windows |
|---|---|
| Connect to Server…, Quit somora, Desktop (Show Desktop) | tray only; the row's "somora" menu of phase 2 is gone |
| New Session…, Close, Reload | row at the top of the desktop; "More" in the other windows (without Close) |
| Keep on Top, Back to Desktop | buttons in the title bar |
| Edit, Minimize, Zoom, Hide, Bring All to Front | none: the page and Windows do it |
| Enter Full Screen | none: maximize; a page's own full screen works |
| About somora | tray: "somora *version*", which only says it |
| Check for Updates…, Check for Updates Automatically | tray |
| Use This Mac with Agents…, Agent Activity on This Mac | tray: "This PC…" or "Use This PC with Agents…", and "Activity…" |

There are no shortcuts of the app's own yet: keys go to the page, and a menu of WinUI does
not hear them there.

### Fixed

- A background command that was started without a session could not be read back from its
  record, so nobody could ask about it or stop it. Only this port had that.

### Different shape, same behaviour

- `WindowCoordinator` sees its windows as `IWebWindow`, and `Announcer` its notices as
  `INotices`, so that both are tested without Windows.
- What became a notice is decided in `Announcer`, on a Mac in `AppDelegate`.

- Swift's `actor DeviceHost` is a class with a lock that is never held across an
  `await`. `onDeed` is called under it, so that a begin comes before its end: it must
  hand the deed on and not wait. The task-local permit is passed as an argument.
- Dispatch sources became threads: one for each output, one that waits for the
  process, one for typing. Output is still taken piece by piece.
- `Activity`, `TicketBook`, `InboxAnnouncer`, `DeedRepeats` and `EventStreamParser`
  are classes, not values. `Activity` has `Copy` and `Equals` for the comparison the
  Mac app makes after each change.
- `PageMessage` reads a `JsonElement`, what WebView2 delivers, not a dictionary.
- `ServerMessage.name` is `ServerMessage.Renamed`.
- A cancelled screen operation is told through a `CancellationToken`.
- Local files that no server reads have .NET's form: a job's `started` is an ISO time,
  and a stored `SingleView` looks like the page's (`{"view":"chat",…}`).
- `ToString` of a pairing leaves its secret out.

### Stricter on purpose

- Writing to a dead link is refused also when the path ends with a slash. The Mac app
  looks at the path with the slash, does not see the link and follows it (read from the
  code, not tried on a Mac).
- A send that throws is caught in the host. In Swift the type of `send` rules it out.

### Kept, although it looks odd

- The key in a link is decoded twice, as a fragment and as a query.
- A key or pairing file that cannot be read counts as empty; the next write replaces it.
- After a command has ended, output that something left behind holds open is waited
  for 3.3 seconds when nothing more comes, not 3.
- The program in a terminal is started through `/bin/sh`, so a program that is
  missing ends with code 127 there and not with `ENOENT`. Linux would not need it.
- `suggestedName` knows the kinds of Mac and falls back to `mac`, as the server does.
- Names in the code and on the line stay the Mac's: `ThisMac`, `somoraMac`,
  `somoraMacClient`. The server's own texts to agents still say "Mac".

## Texts

Changed against the Mac app, everything else is word for word the same:

| Mac | Windows |
|---|---|
| Too many wrong keys from this Mac. The server asks to wait a minute. | Too many wrong keys from this PC. The server asks to wait a minute. |
| "this Mac" and "This Mac" in the windows, the menu and the messages about agents | "this PC", "This PC" |
| [somora] The person at this Mac stopped this command. | [somora] The person at this PC stopped this command. |
| you were using the Mac (in the log) | you were using the PC |
| Show in Finder | Show in File Explorer |
| ⌃⌥⌘. (Control-Option-Command-Period) pauses agents at once, whatever program is in front. | Ctrl+Alt+End pauses agents at once, whatever program is in front. |
| (macOS' own) | Cancel (when the person stops using this PC) |
| (accessibility) …, *agents* at work on this Mac | (tooltip) …, *agents* at work on this PC |
| (no counterpart) | Not the path of a file or folder: … |
| (no counterpart) | The command is too long for Windows, which takes about 32,000 characters. Put it in a file and run that. |
| (no counterpart) | Windows opened no terminal: … / … is missing beside the somora app. |
| (no counterpart) | somora: the command could not be started: … / somora: what this command starts cannot be stopped with it: … (in a background command's output) |
| Full Disk Access, Accessibility, Screen Recording and what is said about them | – (Windows has no such rights) |
| Show Desktop | Open somora ("Show Desktop" is something else on Windows) |
| (accessibility) somora, *n* agents with something unread or a question, … | the tooltip: "somora", "somora, not connected", or the Mac's tooltip |
| (no counterpart) | More |
| the Mac was locked / macOS asks the person something (why there is no look after a hand) | the PC was locked / Windows asks the person something |
| macOS gave none (*why*). (in place of a picture) | Windows gave none (*why*). |
| refused: macOS is asking you (in the log) | refused: Windows is asking you |
| No program on this Mac opens that. | No program on this PC opens that. |
| set does not work in Finder; click and type there. | set does not work in File Explorer; click and type there. |
| press needs keys like "return" or "cmd+s". | press needs keys like "return" or "ctrl+s". |
| *agent* uses the screen  (⌃⌥⌘. stops it) | *agent* uses the screen  (Ctrl+Alt+End stops it) |
| (accessibility) *agent* uses the screen; Control-Option-Command-Period stops it | (tooltip) *agent* uses the screen; Ctrl+Alt+End stops it |
| (no counterpart) | That window belongs to a program that runs as administrator, and Windows lets no program without those rights use it. Only the person can. Nothing was sent. |
| (no counterpart) | the program runs as administrator, and Windows shows little of it to others and lets none use it (why a look is incomplete) |
| Accessibility, Screen Recording and what is said about them | – |
| About somora (the version in its window) | somora *version* |
| (Sparkle) … from the somora menu. | the same, and it is the tray's menu |
| (Sparkle's "The update could not be …" and macOS' own reasons) | The update could not be installed: … |
| (no counterpart) | Terminals or background commands of agents are still running, and they use files of somora. Close the terminals, stop the commands in "This PC…", and try again. Otherwise the update is installed the next time somora quits without them. |
| (no counterpart) | Press any key to close this window. |
| (no counterpart) | this terminal only runs on Windows. (the helper on Linux) |
| (no counterpart) | this terminal could not be opened: *Windows' reason* (no console) |
| your server (in "… needs an update", for an address without a host) | – (there is always a host) |
| No somora server yet? / Install somora on this Mac… / The installer runs in Terminal. … | – (no installer) |

The reason in "The download failed: …" is WebView2's name for it, such as
`NetworkFailed`. When WebView2 itself does not start, its own message stands under
"somora does not answer".

The texts about updates are Sparkle's (2.11.1, the version of the Mac app), taken from its source.

## Package or folder

The app is unpackaged: it starts from the folder it lies in. The build for development
needs .NET 10 on the PC and has the Windows App SDK beside it (`WindowsAppSDKSelfContained`);
what `scripts/build.ps1` makes has .NET in it too. Both programs are published into one folder
and share it. It is handed out as a zip, and as an installer made from the same folder with
Inno Setup:

- for one person, without an administrator, always in `%LOCALAPPDATA%\Programs\somora`. The place
  cannot be chosen, because uninstalling removes the whole folder: updates bring files that
  the installer never knew;
- the app holds a mutex (`ai.somora.windows`), by which the installer and the uninstaller see
  that it runs;
- before it goes, the uninstaller starts `Somora.exe --remove`, which takes back "Open at
  Login" and the registration for notices. Keys and preferences stay (README.md, "Remove").

A package (MSIX) stays the alternative for later. It would

- have an identity, which notices, start at sign-in and the "open with" of Windows use.
  Notices also work without one, through a registration at the start;
- need a signature that the machine trusts, also for tests, and there is no certificate yet;
- have its writes to `%LOCALAPPDATA%` redirected into the package's own folder, so that
  keys and preferences are elsewhere and go when the app is removed;
- be installed and updated by Windows itself, so that `Updates.cs` would go.

In the project that means removing `WindowsPackageType` and adding a manifest.

## Screen

The level "Files, commands and screen" works through Cua Driver 0.87.0, the version of the Mac
app, in its build for Windows. The rules are the Mac's, and so are the requests, answers,
limits and time limits. What Windows and Cua's Windows build make different is below. It has
run on Windows 11 (x64) with this version, through the desktop tests in
`WindowsScreenTests` and by an agent in Notepad. Where a point below says "read", it was read
in Cua's source at this version; "assumed" means only a try can tell.

**The driver**

- **`cua-driver.exe` is fetched by the build** (`FetchCua` in `Somora.App.csproj`; version and
  checksum stand there and nowhere else) into `Tools/` and lies beside the app with
  `cua-LICENSE` and `cua-THIRD_PARTY_NOTICES.md`. It is the archive
  `…-windows-x86_64.zip` and not `…-windows-x86_64-binary.zip`, because the second has no
  licences; `cua-driver.exe` is the same file in both (compared). The other programs in it are not
  shipped: `cua-driver-uia.exe` would need a signature and a place under `Program Files`.
- **It is a child of the app**, spoken to over its pipes, as on a Mac. Nothing goes to
  Cua's makers: telemetry and the look for updates are switched off.
- **"Quit somora" waits up to 1.5 seconds for it to end**, so that an update finds its file free.
- **Pictures are asked for as JPEG** (`screenshot_format`, which Cua's Windows build knows since
  0.86), as on a Mac. A PNG that still comes is made JPEG by the app with GDI+, a part of
  Windows, at quality 85; if that fails the PNG goes, with its own `mime`.
- **Kinds of elements** are those of UI Automation. The app gives them the names a Mac has for them
  (`Edit` is `AXTextField`, `ComboBox` is `AXPopUpButton`), because its rules and the server's
  words go by those. The marks of check boxes come from `selected`.
- **Refusals** come in other shapes: a code beside the text, or only a sentence. What is not clear
  counts as sent, as on a Mac.

**Rights**

- **There are none to give.** Windows has no counterpart of Accessibility and Screen Recording, so
  nothing is asked for, `no-rights` never comes, and the window has no such rows.
- **Programs that run as administrator are out of reach.** Windows (UIPI) drops what a program with
  fewer rights sends there, without a word. So the app compares the integrity levels
  before each hand and refuses it with a text of its own (below) before Cua is asked. A
  refusal of that kind from Cua gets the same text. A look is tried and says that it is incomplete;
  if it fails, the text is the same. Running somora itself as administrator would lift that, for
  the agents too; it is not meant to be used so.
- **User Account Control and Ctrl+Alt+Del** have a desktop of their own that no program sees. While it is
  there everything is refused at once with `macos-asks`, not tried. If User Account Control is set not
  to dim the desktop, its window (`consent.exe`) is on the usual one; it is never shown to
  agents.
- **Never shown to agents** besides: somora's own windows wherever it was started from, WebView2's
  below it, all programs in its folder, and `CredentialUIBroker`, `smartscreen`,
  `LogonUI` and `LockApp`. A Mac has a list of its own programs there. Windows Hello and
  passwords are asked for in `CredentialUIBroker` (assumed to be all of them).

**The person**

- **Whether the person is busy** comes from `GetLastInputInfo`. Unlike on a Mac it counts what programs
  send, so after a hand in front the next one that needs quiet waits up to 3 seconds more.
  Raw input would tell them apart, but touchpads are not always told apart there, and then an
  agent would type while the person does.
- **Clicks**, which only decide whether the focus is given back, do come from raw input, for the mouse
  only and never for keys. It is listened to from the first hand on.
- **What opened a program and took the focus** is not always the program that Windows names, so after
  `open` any other window in front gives the focus back, unless it asks the person something.

**Names, keys and programs**

- **Programs are named after their files** (`notepad`), because Windows has no other name for them at hand.
  Apps from the Store share one program for their windows (`ApplicationFrameHost`); they are named by the
  window's title.
- **`cmd` is Ctrl**, because the server tells agents to press "cmd+s". `option` is Alt. The Windows key is
  `win`. `fn` is refused. `delete` deletes forward, as the key here does; on a Mac it is
  Backspace, which is `backspace` here.
- **`open`** takes a name, the path of a program, or the id of an app from the Store. A file for a
  program is handed to it as its argument. An address in place of a program (`ms-settings:`) is refused as
  other addresses are.
- **`set` in File Explorer** is refused as it is in Finder, and **emoji in Chrome** go to the front, as on
  a Mac. Neither was measured on Windows.

**Several screens and scaling**

- Read: Cua is aware of each screen's scale. Windows, elements and pictures are in real pixels, across all
  screens, with places left of or above the main one below zero. A picture is made smaller only by
  `maxEdge`.
- The app does the same sum as on a Mac, from the picture's size and the window's place, and asks Windows in
  real pixels which window is on top at a point. That was checked with numbers on Linux and with
  no real screen. To be tried: a second screen at another scale, and a window across both.
- A minimized window has no picture ("Windows gave none (minimized)."); `front` restores it.

**The tray** has a symbol for it, a pointer with lines, as the Mac's menu bar has; its tooltip and menu
name the agent and the shortcut.

## Tests

`CoreTests.swift` is `CoreTests.cs`. `DeviceTests.swift` is `DeviceWireTests.cs`,
`DeviceFileTests.cs`, `DeviceProcessTests.cs` and `DeviceHostTests.cs`. Its four
tests of the host with a stand-in for the screen are ported too, because they test
the host.

`WindowsPrivateTests.cs` runs on Windows only (`[WindowsFact]`): rights of folders and
files, appending, DPAPI and back, garbage, and the key file as a whole.

`AppTests.cs` has what of the app needs no window. Its files are compiled into the
tests, because the app project cannot be built on Linux. The Mac app has no tests there.
`WindowTests.cs` has the windows (which chats are out, what the desktop is told, drafts,
what comes back after a restart) and the bridge, `StatusTests.cs` the monitor, the tray's
menu and what becomes a notice.

`TerminalTests.cs` has the handover from the app to the helper through a real pipe, what is
started, the keys, and `RemoteTerminal` against a WebSocket server in the test with a
stand-in for the console. `WindowsConsole` itself is not tested.

New in the tests of Core: corners of addresses, limits and refusals of page messages, all kinds of
events, messages that are none, the exact JSON of hello, state and every answer,
path rules (`Settling`), what `stat` says, resizing, files left open, the limit for
large files, host keys, uptime, and a search with ripgrep where it is installed.

The screen: `ScreenHandsTests.swift` is `ScreenHandsTests.cs`, and `CuaParts` of
`DeviceTests.swift` is `CuaParts` in `CuaDriverTests.cs`, with those of the hands' tests that
need no driver. All of them are ported and run on Linux against the same stand-ins for
Cua, in Python. New are: a hand cancelled in the middle, who uses the screen, opening files, a
program that runs as administrator, a locked PC and a question of Windows, Windows' kinds of
elements and answers, and, in `DeviceTests.cs`, the whole way from the choice of the level over
the line to a hand and the stop shortcut.

`WindowsScreenTests.cs` is for Windows only: programs, what opens a file, the person's input,
JPEG. One test there (`[DesktopFact]`) uses the real Cua Driver with a window of its own. It moves
things on the desktop, so it only runs with `SOMORA_SCREEN_TEST=1` and not in a build.

Tests marked `[DeviceFact]` use a POSIX shell and are skipped on Windows. Their
counterparts are in `WindowsDeviceTests.cs`: files, the closed folder, commands, ending
them, a terminal and background commands on Windows itself.

`WindowsPartsTests.cs` checks everywhere what of the Windows side is only texts and numbers:
paths, modes, codes, command lines, the firmware's tables, and the helper around a
background command. `DeviceTests.cs` has the app's side against a WebSocket server in the
test: pairing and its refusals, hello, levels, pause, the stop shortcut, the menu, how a line
ends and comes back, and unpairing. The windows themselves are not tested.

`UpdateTests.cs` has the feed and the signatures against a web server in the test, what waits, when
the person is asked, and replacing the files. The registry, the windows, the installer and
the app replacing itself are not tested.

## Packages

`Somora.Core` has none. `Somora.Terminal` has none either. The tests use `xunit`, and `xunit.runner.visualstudio` and
`Microsoft.NET.Test.Sdk`, without which `dotnet test` does not find xUnit tests.

`Somora.App` has

- `Microsoft.WindowsAppSDK`, which brings the WebView2 SDK in the version its control was made
  for. Its parts for AI, machine learning, search and widgets are left out (`ExcludeAssets`); the
  app does not use them;
- `NetSparkleUpdater.SparkleUpdater` 3.1.0, the newest that is no preview (4.0 is one). Only
  the core package, without its windows. It is built for .NET 10 and brings one small package,
  `NetSparkleUpdater.Chaos.NaCl`, for Ed25519, which .NET itself does not have. The tests use it too.

Fetched into `Tools/` by the build and never committed: ripgrep and Cua Driver, which are handed out
with the app, and, only for building, Inno Setup 6.7.4, the
version checked by its SHA-256 (there is a 7, but 6 is still kept up and its scripts are the known
ones); and, once there is a key, `NetSparkleUpdater.Tools.AppCastGenerator` 2.9.0, which signs,
because PowerShell cannot.

## Known problems with the server

Nothing outside `apps/windows` was changed. The app is written as if the server accepted
Windows' paths. What was read there and does not yet:

- `helloOf` in `src/clients/hub.ts` only accepts a `home` that begins with `/`. A
  Windows home (`C:\Users\…`) is refused as "not a hello", and the line never opens.
- `src/machines/index.ts` and `src/tools/file/remote.ts` take `C:\…` for a relative path and
  put the home in front of it, which is then `bad-path` here. Relative paths and `~/`
  work.
- The blocks for `.ssh` and other secrets (`src/tools/file/policy.ts`) compare with `/` and with
  the case as it is, so `~\.ssh` or `.SSH` gets past them.
- `src/machines/person-shell.ts` and `src/tmux/remote-sessions.ts` build commands for
  a POSIX shell, so a terminal on this PC from the web client fails under PowerShell.
- What agents are told about a machine speaks of a Mac, not of PowerShell.
- The same goes for the screen (`src/tools/computer/tools.ts`, `explainScreen` in `src/machines/client.ts`):
  a question of Windows is told as "macOS is asking the person something", keys are "cmd+s".
  Nothing fails by it. Pictures are stored as `.jpg` also in the rare case that they are PNG.
- There is nothing yet at `/api/windows/appcast.xml` and `/download/windows` on somora.ai. Until
  there is, looking for updates fails: without a word by itself, with a message by hand.
- `readOwnMachine` in `src/server/routes/clients.ts` knows only macOS, so a server on
  the same Windows machine is not recognised.
