# Porting notes

How `apps/macos/Sources/Core` became `src/Somora.Core` and
`apps/macos/Sources/Somora` becomes `src/Somora.App`, and every place where they
differ on purpose. Names, wire format, limits, error codes and texts are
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
| `Device/DeviceFiles.swift` | `Device/DeviceFiles.cs`, `Platform/Posix/PosixFiles.cs` | rules complete; Windows file system: phase 5 |
| `Device/DeviceCommand.swift` | `Device/DeviceCommand.cs`, `Platform/Posix/PosixProcesses.cs` | rules complete; ConPTY, pipes, job objects, shell: phase 5 |
| `Device/DeviceJobs.swift` | `Device/DeviceJobs.cs`, `Platform/Posix/PosixProcesses.cs` | rules complete; Windows processes: phase 5 |
| `Device/DeviceHost.swift` | `Device/DeviceHost.cs`, `Device/DeviceInfo.cs` | complete |
| `Device/ScreenWords.swift` | `Device/ScreenWords.cs` | complete, see "Screen" |
| `Device/DeviceScreen.swift` | `Device/ScreenAccess.cs` | only the types that cross the line and the protocol `ScreenAccess`; the rest: phase 7 |
| `Device/DeviceHands.swift` | – | phase 7 |
| `Device/CuaDriver.swift` | – | phase 7 |

New here: `Json.cs` (JSON as Swift's coders do it) and `Platform/DevicePlatform.cs`
(the interfaces, and which implementation counts).

## What Windows still needs

These throw `NotImplementedException` on Windows, so an agent's request ends with
`fail`, code `failed` and a text that says what is missing.

| Interface | Windows now | Later |
|---|---|---|
| `IPrivateStorage` | ACL for the person alone | – |
| `IKeyProtection` | DPAPI for the person | – |
| `IMachineIdentity` | name, model, system, SSH folder | `HardwareNumber`: SMBIOS UUID or MachineGuid (phase 5) |
| `ITmux` | none, so no sessions and no `tmux` in `programs` | – |
| `IDeviceFileSystem` | missing | phase 5; what to mind is noted at `WindowsFileSystem` |
| `IShell`, `IProcessStarter`, `IBackgroundProcesses` | missing | phase 5 |

`WindowsPrivateTests` checks ACL and DPAPI. It is skipped on Linux, where it was
written, so until it has passed on Windows neither is proven.

## Files: App

Paths are below `apps/macos/Sources/Somora` and `apps/windows/src/Somora.App`.

| Swift | C# | State |
|---|---|---|
| `main.swift`, `AppDelegate.swift` | `App.xaml`, `App.xaml.cs` | start, sign-in, server too old; tray, notices, wake: phase 3; device: phase 5 |
| `LaunchOptions.swift` | `LaunchOptions.cs` | `--server`, `--key-file`; `--device`: phase 5; `--self-check`: not planned yet |
| `Preferences.swift` | `Preferences.cs`, `WindowFrame.cs` | server and place of the desktop; open windows, display settings: phase 3 |
| `KeyStore.swift` | `KeyStore.cs`, `AppFolder.cs` | complete |
| `ServerClient.swift` | `ServerClient.cs`, `Problems.cs` | sign-in, version, events; lists, history, sessions: phase 3; pairing: phase 5 |
| `Monitor.swift` | `Monitor.cs` | connects, checks the version, connects again; activity, inbox, lists: phase 3 |
| `WebWindow.swift` | `WebWindow.cs` | the desktop; chats, files, pages, keep on top, drafts: phase 3 |
| `Bridge.swift` | `Bridge.cs` | no features; drafts and shared settings: phase 3 |
| `WindowCoordinator.swift` | `WindowCoordinator.cs` | the desktop; the rest: phase 3 |
| `Panels.swift` | `ConnectWindow.cs`, `OfflineView.cs` | complete but for "Install somora on this Mac…"; `NewSession`: phase 3 |
| `MainMenu.swift` | `MainMenu.cs` | connect, quit, reload; the rest with what it does |
| `MenuBarItem.swift`, `Notifier.swift` | – | phase 3 |
| `TerminalService.swift` | – | phase 4 |
| `Device.swift`, `DeviceWindows.swift`, `StopKey.swift` | – | phase 5 |
| `Updates.swift` | – | phase 6 |
| `InstallHere.swift` | – | none: the server does not install on Windows |
| `SelfCheck.swift` | – | open |

New here: `Log.cs` (the system's log on a Mac is `app.log` in the app's folder, started
anew each time, without contents) and `WithoutMarkup.cs` (for the check on Linux).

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

- **Closing the desktop quits**, and so does closing the sign-in window when it is the
  only one. The life without windows comes with the tray (phase 3).
- **The menu is a row in the window.** Windows has no other place for it until there is
  a tray, and without it nobody could change to another server.
- **The answer to a page's message is always `false`**, "it did not happen", so that the
  page does it itself. WebView2 has no replies; a real one needs numbered messages.
  With no features the page sends none in normal use.
- **The bridge leaves frames alone by itself**, because WebView2 runs the script there too.
- **A page of the same server that wants a window** opens in the browser, where the
  person may have to sign in. The app's own windows for it: phase 3.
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
- **The title bar follows Windows' light or dark**, not the page's colour, and the
  desktop does not connect at once after sleep. Both: phase 3.
- **A second start opens a second app.** macOS prevents that by itself; here it comes with
  the tray (phase 3).
- Between screens of different scale, places and sizes are kept in pixels.

### Different shape, same behaviour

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
- **Texts say "Mac" and "macOS"**, also those agents and the log get, for example
  `[somora] The person at this Mac stopped this command.` Whether they change on
  Windows has to be decided together with the texts of the server.

## Texts

Changed against the Mac app, everything else is word for word the same:

| Mac | Windows |
|---|---|
| Too many wrong keys from this Mac. The server asks to wait a minute. | Too many wrong keys from this PC. The server asks to wait a minute. |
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

TODO(phase 5): tests marked `[DeviceFact]` are skipped on Windows. Many use
`/bin/sh` and need a Windows counterpart.

## Packages

`Somora.Core` has none. The tests use `xunit`, and `xunit.runner.visualstudio` and
`Microsoft.NET.Test.Sdk`, without which `dotnet test` does not find xUnit tests.

`Somora.App` has `Microsoft.WindowsAppSDK`, which brings the WebView2 SDK in the version
its control was made for. It also brings parts for AI that the app does not use;
leaving them out makes the folder smaller (phase 6).

## Known problems with the server

Nothing outside `apps/windows` was changed. Before phase 5 can work:

- `helloOf` in `src/clients/hub.ts` only accepts a `home` that begins with `/`. A
  Windows home (`C:\Users\…`) is refused as "not a hello", and the line never opens.
- `src/machines/person-shell.ts` and `src/tmux/remote-sessions.ts` build commands for
  a POSIX shell, and the file tools check paths with `/`.
- `readOwnMachine` in `src/server/routes/clients.ts` knows only macOS, so a server on
  the same Windows machine is not recognised.
