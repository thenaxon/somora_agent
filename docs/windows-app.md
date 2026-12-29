# Windows app

The somora app for Windows shows the web desktop of a somora server in a
Windows window and adds what a browser cannot do. It does the same as the
[Mac app](mac-app.md). The server runs on another machine, or in WSL on
the same PC ([A server on this PC](#a-server-on-this-pc)).

The app is optional. Everything works without it, in the web client, the
phone app and the terminal client, as before; nothing changes for
installations that do not use it.

- **Chats in windows of their own.** The button in a chat's title bar
  takes it out of the desktop; the one in its own window puts it back. A
  chat is open once: clicking the agent brings its window forward.
  Windows come back after a restart and can stay on top. Files open the
  same way, and so do Sessions, Media and Projects, with their
  selection, filters and search.
- **Terminals in Windows Terminal.** The terminal icon and tmux sessions,
  also those on SSH resources, open in Windows Terminal. The app connects
  them through the somora server, so the PC needs no SSH access. Hold Alt
  to open one in the web desktop instead.
- **The tray** shows whether the server answers and who has something
  unread. Closing the last window does not end the app; **Quit somora**
  in the tray's menu does.
- **Notifications** for replies, questions and the inbox, but not for
  the chat in front, nor for what agents say to each other.
- **Your PC as a machine for agents**, if you want that. See
  [Use this PC with agents](#use-this-pc-with-agents).

Links to other sites open in your browser.

## Install

The app needs Windows 10 (version 2004) or later on x64, with the
WebView2 runtime, which Windows 11 has. On Windows 10 without it, get
the Evergreen runtime from
[Microsoft](https://developer.microsoft.com/microsoft-edge/webview2/).
The app brings its own .NET.

1. Download the installer from `https://somora.ai/download/windows`.
2. Run it. It installs for you alone, without administrator rights,
   into `%LOCALAPPDATA%\Programs\somora`, with an entry in the Start
   menu.

The app is not signed with a certificate yet, so Windows warns about the
download: choose **More info**, then **Run anyway**, or **Run** if it
asks in a window named Open File - Security Warning. With Smart App
Control turned on (Windows Security > App & browser control), Windows
blocks unsigned apps without that choice, so the app does not run there
yet.

**Open at Login** in the tray's menu starts the app when you sign in; the
installer offers the same.

## Sign in

The app needs a somora server of version 2026.1229.1 or later. It asks
for the server's address and its key. On the server, `somora key` shows
the key. The link from `somora key link` can be pasted as the address;
it carries the key. The key is kept in a file only you can read,
encrypted for your Windows user, in `%LOCALAPPDATA%\ai.somora.windows`.

Use HTTPS if you can ([Setup](setup.md#https-via-tailscale)). Over plain
HTTP the desktop window shares six connections among all its chats, as
in any browser.

### A server on this PC

**Install somora on this PC…** in the same window sets somora up in
WSL, in a Linux distribution of its own named `somora`. A window shows
each step:

1. Without WSL, Windows asks for administrator rights to install it.
   Restart Windows, then choose **Install somora on this PC…** again.
2. Ubuntu is downloaded, about 400 MB, with a Linux user named after
   your Windows user. It has no password and no `sudo`: the app does the
   system part itself.
3. A task named `somora WSL (app)` keeps WSL running from every sign-in
   on. Windows would otherwise stop it some seconds after its last
   window closes.
4. The official installer puts in somora, about 1.6 GB, and the setup
   assistant asks which models to use.

The app waits meanwhile. As soon as somora runs, it reads the key and
connects by itself. When the assistant ends without starting somora,
because no model was chosen yet, run `wsl -d somora` and then
`somora setup`. Choosing **Install somora on this PC…** again keeps
what is done and finishes the rest.

Agents in this distribution see neither Windows' programs nor its
drives. To let them use the PC, choose
[Use This PC with Agents](#use-this-pc-with-agents); the levels there
decide. Only this PC reaches the server, at `http://localhost:18737`.

**Remove somora from this PC…** in the tray's menu stops the server,
removes the task and lets WSL end the distribution. Its files stay,
with your agents' memory and sessions; installing again brings it back
as it was. To delete everything, run `wsl --unregister somora` in
PowerShell afterwards. That cannot be undone.

## Use this PC with agents

**Use This PC with Agents…** in the tray's menu pairs the PC with the
server. Agents then see it as a [resource](resources.md) under the name
you give it, beside the SSH resources, and use the same tools. It needs
no SSH access to the PC and works while the app runs. Once the PC is
paired, the entry is called **This PC…** and opens the same window.

You decide in that window what agents may use, for all of them at once:

| Level | Agents can |
|---|---|
| Nothing | see that the PC is there |
| Files | read, search and write what your user can reach |
| Files and commands | also run commands in Windows PowerShell, as you would |
| Files, commands and screen | also see and use the windows of your apps |

A command can do whatever you can do in PowerShell, so the last two
levels give your agents your user account. With the screen, pictures of
your windows go to your server and to the model the agent uses. Windows
of programs that run as administrator stay closed to agents.
Ctrl+Alt+End pauses agent access at once, as **Pause Agent Access**
does, whatever app is in front.

- **Pause Agent Access** in the tray's menu stops what is running and refuses
  everything else until you allow it again. Background commands go on;
  the same window lists them, each with a button to stop it.
- **Activity…** in the tray's menu opens Agent Activity on This PC,
  which lists who did what and when. Contents
  of files and output are not kept.
- The level is kept on the PC and the app checks it, not the server.
- The connection has to be encrypted: HTTPS or Tailscale. Over plain
  HTTP the app refuses to pair, unless the server runs on this PC, for
  example in WSL at `http://localhost:18737`.
- Paths are written as on Windows (`C:\Users\…` or `C:/Users/…`) or
  relative to your home folder. The places that hold keys stay closed in
  every spelling ([Security](security.md#files)).
- There is no tmux on Windows. What background commands write is in
  `%LOCALAPPDATA%\somora\Logs`.

**Stop Using This PC…** in the same window ends the pairing on both
sides.

## Updates

The app asks once, at its second start, whether it may look for new
versions by itself, once a day. **Check for Updates Automatically** in
the tray's menu changes that later; **Check for Updates…** looks now. A
new version is offered in a window, or, if you let the app download
updates by itself, installed when you quit it. Every update is signed,
and the app takes no other.

The request goes to `https://somora.ai/api/windows/appcast.xml` and
names only the app's version, the version of Windows and the CPU type,
for example `somora-windows/0.1.0 (Windows 10.0.26300; x64)`.
[The daily update check](setup.md#the-daily-update-check) says what
somora.ai keeps of it.

## Remove

If the app installed somora on this PC, choose **Remove somora from this
PC…** first ([A server on this PC](#a-server-on-this-pc)): uninstalling
the app leaves that server and its sign-in task running.

Stop using the PC with agents too, or the server lists it until you
remove the resource there. Quit the app in the tray, then uninstall it
in **Settings > Apps > Installed apps**. Your settings stay, in case you
install it again; to remove them too, delete
`%LOCALAPPDATA%\ai.somora.windows` and `%LOCALAPPDATA%\somora`.

## See also

- [Web client](web.md): the desktop the app shows
- [Mac app](mac-app.md): the same on a Mac
- [Resources](resources.md): what agents do on a paired PC
- [Security](security.md): what the levels open up
- [Setup](setup.md): the daily update check
