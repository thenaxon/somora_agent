# somora for Windows

A Windows app for a [somora](../../README.md) server: a port of the
[Mac app](../macos/README.md), with the same protocols, texts and behaviour.

The app shows the server's web desktop, and chats and files in windows of their own,
which come back after a restart and can stay on top. It lives in the tray: the symbol
shows whether the server answers and who has something unread, and closing the last
window does not end it ("Quit somora" in its menu does). Notifications tell of replies,
questions and the inbox. The terminal icon and tmux
sessions open in Windows Terminal, connected through the somora server, so this PC needs no
SSH access; hold Alt to open one in the web desktop instead. "Use this PC with agents"
follows. What was ported from where, and where it differs, is in
[PORTING.md](PORTING.md).

## Build

Needs the .NET 10 SDK, nothing else; the Windows App SDK comes from NuGet.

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

## Run

On Windows 10 (2004) or later, x64, with the WebView2 runtime, which Windows 11 has:

```powershell
src\Somora.App\bin\Debug\net10.0-windows10.0.19041.0\win-x64\Somora.exe
```

`somora-terminal.exe` beside it shows the terminals; the app starts it. Without Windows
Terminal they open in a plain console window.

The folder can be copied to another PC that has the .NET 10 runtime.

| Option | For |
|---|---|
| `--server <address>` | A server for this run only |
| `--key-file <file>` | Its key |

Keys, preferences, the web view's store and `app.log` are in
`%LOCALAPPDATA%\ai.somora.windows`. A debug build has the developer tools (F12).

The app runs once: a second start brings the first one forward, whatever its options. Quit
it in the tray before starting a new build. As administrator it gets no notifications.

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

This takes about half a minute: some tests wait for time limits, one after the
other. On Linux they start real commands, terminals and background jobs. On
Windows those are skipped until their Windows side is written.

The tests of DPAPI need a sign-in with the password. Over SSH with a key Windows
probably refuses them; run them in a window on the PC, or as a task as above.

## Where things are

| Folder | Holds |
|---|---|
| `src/Somora.App` | The app: windows, tray, notices, sign-in, connection |
| `src/Somora.Terminal` | The helper that runs in Windows Terminal and connects it with the server |
| `src/Somora.Core` | Logic without a user interface |
| `src/Somora.Core/Device` | This machine as one that agents can use |
| `src/Somora.Core/Platform` | What the logic needs from the system, as interfaces |
| `src/Somora.Core/Platform/Windows` | Their Windows side; what is missing says so when it is called |
| `src/Somora.Core/Platform/Posix` | Their Linux side, for the tests |
| `tests/Somora.Core.Tests` | Tests |

The other side of the bridge between page and app is `web/src/lib/mac-app.ts`,
and of the pairing `src/clients/` and `src/machines/client.ts`.
