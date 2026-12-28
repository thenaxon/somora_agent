# somora for Windows

A Windows app for a [somora](../../README.md) server: a port of the
[Mac app](../macos/README.md), with the same protocols, texts and behaviour.

The app shows the server's web desktop, and chats and files in windows of their own,
which come back after a restart and can stay on top. It lives in the tray: the symbol
shows whether the server answers and who has something unread, and closing the last
window does not end it ("Quit somora" in its menu does). Notifications tell of replies,
questions and the inbox. The terminal icon and tmux
sessions open in Windows Terminal, connected through the somora server, so this PC needs no
SSH access; hold Alt to open one in the web desktop instead. With "Use This PC with
Agents…" in the tray, agents work on this PC, as far as the person allows: nothing, files,
files and commands, or files, commands and screen. Commands run in Windows PowerShell.
With the screen, agents also see and use the windows of your apps; pictures of them go to
your server and to the model the agent uses. Windows of programs that run as administrator
stay closed to them. Ctrl+Alt+End pauses agents at once and ends their use of the screen. What was ported from where, and where it differs, is in
[PORTING.md](PORTING.md).

## Install

Windows 10 (2004) or later, x64, with the WebView2 runtime, which Windows 11 has. .NET
comes with the app. Either

- run `somora-windows-setup-<version>.exe`. It installs for you alone, without an
  administrator, into `%LOCALAPPDATA%\Programs\somora`, with an entry in the Start menu; or
- unpack `somora-windows-<version>.zip` anywhere and start `Somora.exe` in it. The app then
  updates itself there too, as long as you may write to that folder.

Neither is signed yet, so Windows warns about the download: "More info", "Run anyway".

**Open at Login** in the tray's menu starts the app when you sign in; the installer offers
the same. It holds for the copy it was chosen in, so choose it again after moving the folder.
Windows lists it under Settings > Apps > Startup.

## Updates

The app asks once, at its second start, whether it may look for new versions by itself,
once a day. **Check for Updates Automatically** in the tray's menu changes that later;
**Check for Updates…** looks now. A new version is offered in a window, or, if you let the app
download updates by itself, installed when you quit it. If Windows shuts down before you do,
it is installed at the next start.

Open terminals and background commands of agents use files of the app. While there are any,
an update waits: close the terminals and stop the commands in "This PC…".

The request goes to `https://somora.ai/api/windows/appcast.xml` and names only the app's
version, the version of Windows and the CPU type, for example
`somora-windows/0.1.0 (Windows 10.0.26200; x64)`.

## Remove

Stop using the PC with agents first ("This PC…" > "Stop Using This PC…"), or the server lists
it until you remove the resource there. Quit the app in the tray. Then

- installed: Settings > Apps > Installed apps > somora > Uninstall. This removes the app's
  whole folder, the Start menu entry, "Open at Login" and what Windows knew of its
  notifications;
- from the zip: switch "Open at Login" off before you quit, then delete the folder.

Either way your settings stay, in case you install it again. To remove them too, delete

| Folder | Holds |
|---|---|
| `%LOCALAPPDATA%\ai.somora.windows` | Keys, preferences, the pairing, the activity of agents, the web pages' store with the login, `app.log` |
| `%LOCALAPPDATA%\somora` | What background commands of agents wrote |

```powershell
Remove-Item -Recurse "$env:LOCALAPPDATA\ai.somora.windows", "$env:LOCALAPPDATA\somora"
```

## Build

Needs the .NET 10 SDK, nothing else; the Windows App SDK comes from NuGet, and on Windows
the build fetches ripgrep and Cua's `cua-driver` from GitHub once, into `Tools/`, pinned
versions checked against their checksums.

```bash
dotnet build
```

Warnings are errors. On Linux the same command builds the logic and its tests; the
app is an empty library there (the conditions are in `Somora.App.csproj`). To let the
compiler check the app's code on Linux too, which fetches over 1 GB of packages the
first time:

```bash
dotnet build src/Somora.App -p:CheckApp=true -t:Restore,Compile
```

It does not check `App.xaml` and makes no app.

### For others

On Windows, in PowerShell (5.1 or later):

```powershell
scripts\build.ps1 Release    # builds, tests, packs build\dist\somora-windows-<version>.zip
scripts\installer.ps1        # makes build\dist\somora-windows-setup-<version>.exe out of the same build
scripts\appcast.ps1 build\dist\somora-windows-<version>.zip <download-url>   # adds it to appcast.xml
```

The version is `<Version>` in `src/Somora.App/Somora.App.csproj` and nowhere else.
`installer.ps1` gets [Inno Setup](https://jrsoftware.org/isinfo.php) once, into `Tools/`. If
scripts are not allowed on the PC, put `powershell -ExecutionPolicy Bypass -File` in front.

`appcast.ps1` keeps the ten newest versions. The zip is what the app downloads; the
installer is only for the first time. Keys for signed updates are explained in the script. There
is no certificate for the programs yet; `scripts/signing.ps1` says what one would add, and
`build.ps1` and `installer.ps1` sign as soon as its variables are set.

A CI job needs a Windows runner with the .NET 10 SDK and these commands, in `apps/windows`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build.ps1 Release
powershell -ExecutionPolicy Bypass -File scripts\installer.ps1
```

and to keep `build\dist\*`. On a Linux runner `dotnet build` and `dotnet test` check the rest.
The tests of DPAPI need the profile of the person they run as (see [Check](#check));
`-SkipTests` leaves all tests out.

### Trying an update

```powershell
scripts\build.ps1 Release                 # the version there is: install it, or unpack its zip
scripts\build.ps1 Release -Version 0.1.1  # a newer one
scripts\appcast.ps1 build\dist\somora-windows-0.1.1.zip somora-windows-0.1.1.zip build\dist\appcast.xml
& "$env:LOCALAPPDATA\Programs\somora\Somora.exe" --feed "file:///$("$PWD\build\dist\appcast.xml".Replace('\','/'))"
```

Quit a running somora before the last line. "Check for Updates…" then finds 0.1.1. A web server on
this PC works too (`--feed http://localhost:8000/appcast.xml`). After the update the app
starts without the option and looks at somora.ai again.

## Run

On Windows 10 (2004) or later, x64, with the WebView2 runtime, which Windows 11 has:

```powershell
src\Somora.App\bin\Debug\net10.0-windows10.0.19041.0\win-x64\Somora.exe
```

`somora-terminal.exe` beside it shows the terminals; the app starts it. Without Windows
Terminal they open in a plain console window.

This folder can be copied to another PC that has the .NET 10 runtime; the one that
`scripts/build.ps1` makes runs without it.

| Option | For |
|---|---|
| `--server <address>` | A server for this run only |
| `--key-file <file>` | Its key |
| `--feed <address>` | Another feed for updates: HTTPS, or a file or `http://localhost` on this PC. A debug build looks for updates only with it |
| `--remove` | For the uninstaller: takes back what Windows was told about the app, and ends |
| `--device <name>` | Debug builds: pairs this PC under this name, with files and commands, without asking |

Keys, preferences, the pairing, what agents did, the web view's store and `app.log` are in
`%LOCALAPPDATA%\ai.somora.windows`, which agents cannot reach with their file tools. What
background commands write is in `%LOCALAPPDATA%\somora\Logs`. A debug build has the developer tools (F12).

The app runs once: a second start brings the first one forward, whatever its options. Quit
it in the tray before starting a new build. Background commands of agents go on without it
and keep `somora-terminal.exe` in use; stop them in "This PC…" first. As administrator it gets no notifications.

A program started over SSH has no desktop to show windows on. A task starts it on the
desktop of the person who is signed in:

```powershell
schtasks /create /tn somora /sc once /st 00:00 /it /f /tr "C:\path\to\Somora.exe"
schtasks /run /tn somora
```

## Check

```bash
dotnet test
```

This takes under a minute: some tests wait for time limits, one after the
other. On Linux they start real commands, terminals and background jobs. On
Windows others take their place (`WindowsDeviceTests.cs`), with PowerShell.

One test uses the real `cua-driver` with a window that it opens on your desktop. It only runs
when asked for, after a build, and in a window on the PC:

```powershell
$env:SOMORA_SCREEN_TEST = 1; dotnet test --filter WindowsScreenTests
```

The tests of DPAPI need a sign-in with the password. Over SSH with a key Windows
probably refuses them; run them in a window on the PC, or as a task as above.

## Where things are

| Folder | Holds |
|---|---|
| `src/Somora.App` | The app: windows, tray, notices, sign-in, connection, agents on this PC |
| `src/Somora.Terminal` | The helper that runs in Windows Terminal and connects it with the server, is around background commands, and puts updates in place |
| `src/Somora.Core` | Logic without a user interface |
| `src/Somora.Core/Device` | This machine as one that agents can use |
| `src/Somora.Core/Platform` | What the logic needs from the system, as interfaces |
| `src/Somora.Core/Platform/Windows` | Their Windows side |
| `src/Somora.Core/Platform/Posix` | Their Linux side, for the tests |
| `tests/Somora.Core.Tests` | Tests |
| `scripts` | Release build, installer, update feed, signing |

The other side of the bridge between page and app is `web/src/lib/mac-app.ts`,
and of the pairing `src/clients/` and `src/machines/client.ts`.
