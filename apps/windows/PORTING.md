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
| `Device/DeviceScreen.swift` | `Device/ScreenAccess.cs` | only the types that cross the line and the protocol `ScreenAccess`; the rest: phase 7 |
| `Device/DeviceHands.swift` | – | phase 7 |
| `Device/CuaDriver.swift` | – | phase 7 |

New here: `Json.cs` (JSON as Swift's coders do it), `Platform/DevicePlatform.cs`
(the interfaces, and which implementation counts), `Platform/HelperCommand.cs` (what the
app asks its helper for) and `Device/MachineNumber.cs` (see "This PC with agents").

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

Nothing is missing but the screen (phase 7). All of this was written on Linux, where it
compiles but cannot run. The tests marked `[WindowsFact]` check it; until they have passed
on Windows none of it is proven.

## Files: App

Paths are below `apps/macos/Sources/Somora` and `apps/windows/src/Somora.App`.

| Swift | C# | State |
|---|---|---|
| `main.swift`, `AppDelegate.swift` | `Program.cs`, `App.xaml`, `App.xaml.cs`, `Notices.cs` | `Program.cs` has the start and the one instance, `Announcer` in `Notices.cs` which reply or question becomes a notice |
| `LaunchOptions.swift` | `LaunchOptions.cs` | `--server`, `--key-file`, `--device`; `--self-check`: not planned yet |
| `Preferences.swift` | `Preferences.cs`, `WindowFrame.cs` | complete |
| `KeyStore.swift` | `KeyStore.cs`, `AppFolder.cs` | complete |
| `ServerClient.swift` | `ServerClient.cs`, `Problems.cs` | complete |
| `Monitor.swift` | `Monitor.cs` | complete |
| `WebWindow.swift` | `WebWindow.cs` | complete |
| `Bridge.swift` | `Bridge.cs` | complete |
| `WindowCoordinator.swift` | `WindowCoordinator.cs` | complete |
| `Panels.swift` | `ConnectWindow.cs`, `OfflineView.cs`, `NewSession.cs` | complete but for "Install somora on this Mac…" |
| `MainMenu.swift` | `MainMenu.cs` | new session, close, reload; see "The menu" |
| `MenuBarItem.swift` | `TrayMenu.cs` (what it says), `Tray.cs` (Windows' side) | complete but for "Open at Login" (phase 6) and the screen (phase 7) |
| `Notifier.swift` | `Notices.cs` (contents, targets), `Notifier.cs` (Windows' side) | complete |
| `TerminalService.swift` | `TerminalService.cs`, `TerminalCommand.cs` (what is started) | complete |
| `Device.swift` | `Device.cs`, `DeviceLine.cs` | complete but for the screen (phase 7) |
| `DeviceWindows.swift` | `DeviceWindow.cs`, `ActivityWindow.cs`, `SmallWindow.cs`, `AgentLevel.cs` | complete but for the level with the screen (phase 7), the rights of macOS (none here) and "Open at Login" (phase 6) |
| `StopKey.swift` | `StopKey.cs`, `Tray.cs` (gets the message) | complete |
| `Updates.swift` | – | phase 6 |
| `InstallHere.swift` | – | none: the server does not install on Windows |
| `SelfCheck.swift` | – | open |

New here: `Log.cs` (the system's log on a Mac is `app.log` in the app's folder, started
anew each time, without contents) and `WithoutMarkup.cs` (for the check on Linux).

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
- **"Open at Login" is missing** until the installer gives the app a fixed place (phase 6).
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
  runs, `somora-terminal.exe` is in use: a build or an update cannot replace it.
- **Where things are:** what is known about them in `Background` in the app's folder, their
  output in `%LOCALAPPDATA%\somora\Logs`, on a Mac `~/Library/Logs/somora`. Agents may read
  there. The activity is in `Activity` in the app's folder.

**The line**

- **.NET asks the server by itself whether it is there**, every 10 seconds, and ends the line
  15 seconds after a question without an answer; a Mac does so every 25 seconds. There is
  no way to ask right after sleep. When this PC then has another address on the way to the
  server, the line is ended at once.
- **The screen** is always `false` in hello and state, also when the stored pairing says
  otherwise, and there is no level for it.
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
| About, updates | phase 6 |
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
| (no counterpart) | Press any key to close this window. |
| (no counterpart) | this terminal only runs on Windows. (the helper on Linux) |
| (no counterpart) | this terminal could not be opened: *Windows' reason* (no console) |
| your server (in "… needs an update", for an address without a host) | – (there is always a host) |
| No somora server yet? / Install somora on this Mac… / The installer runs in Terminal. … | – (no installer) |

The reason in "The download failed: …" is WebView2's name for it, such as
`NetworkFailed`. When WebView2 itself does not start, its own message stands under
"somora does not answer".

## Package or folder

The app is unpackaged: it starts from the folder it was built into, also from one that
was copied over SSH. The Windows App SDK lies beside it (`WindowsAppSDKSelfContained`),
.NET 10 has to be installed. As a package (MSIX) it would

- have an identity, which notices, start at sign-in and the "open with" of Windows use.
  Notices also work without one, through a registration at the start;
- need a signature that the machine trusts, also for tests;
- have its writes to `%LOCALAPPDATA%` redirected into the package's own folder, so that
  keys and preferences are elsewhere and go when the app is removed;
- be installed and updated by Windows itself.

In the project that means removing `WindowsPackageType` and adding a manifest. To be
decided with the installer (phase 6).

## Screen

Without something that implements `IScreenAccess`, a `screen` request is answered as
the Mac app answers it when the level is not there: `paused`, `nothing-allowed`,
`files-only` or `no-screen`, checked in the same order. Refused requests are written
into the log, which names the hand, so `ScreenWords` is here already. The host also
passes requests on to an `IScreenAccess`, because that is part of `DeviceHost.swift`.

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

TODO(phase 7), not ported:

- from `CuaParts` in `DeviceTests.swift`: `degradedCodes`, `hiddenWindows`,
  `shownTextAfterItsElement`, `speaksMCP`, `stuckAtTheStart`
- all of `ScreenHandsTests.swift`: `oneAtATime`, `addressesAfterAHand`,
  `othersHandsMakeLooksOld`, `refusedLeavesAddresses`, `longText`, `unknownCount`,
  `webSelect`, `select`, `personBusy`, `stopInTheMiddle`, `points`, `notOurs`,
  `elementOrPoint`, `noLookNoProof`, `setShowsOrNot`, `focusGivenBack`,
  `samePersonWaits`, `twoAlike`, `stopBeforeCua`, `keys`, `changes`

Tests marked `[DeviceFact]` use a POSIX shell and are skipped on Windows. Their
counterparts are in `WindowsDeviceTests.cs`: files, the closed folder, commands, ending
them, a terminal and background commands on Windows itself.

`WindowsPartsTests.cs` checks everywhere what of the Windows side is only texts and numbers:
paths, modes, codes, command lines, the firmware's tables, and the helper around a
background command. `DeviceTests.cs` has the app's side against a WebSocket server in the
test: pairing and its refusals, hello, levels, pause, the stop shortcut, the menu, how a line
ends and comes back, and unpairing. The windows themselves are not tested.

## Packages

`Somora.Core` has none. `Somora.Terminal` has none either. The tests use `xunit`, and `xunit.runner.visualstudio` and
`Microsoft.NET.Test.Sdk`, without which `dotnet test` does not find xUnit tests.

`Somora.App` has `Microsoft.WindowsAppSDK`, which brings the WebView2 SDK in the version
its control was made for. It also brings parts for AI that the app does not use;
leaving them out makes the folder smaller (phase 6).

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
- `readOwnMachine` in `src/server/routes/clients.ts` knows only macOS, so a server on
  the same Windows machine is not recognised.
