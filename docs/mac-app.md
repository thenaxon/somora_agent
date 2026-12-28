# Mac app

The somora app shows the web desktop of a somora server in a Mac window
and adds what a browser cannot do. The server can run on this Mac or on
another machine.

The app is optional. Everything works without it, in the web client, the
phone app and the terminal client, as before; nothing changes for
installations that do not use it.

- **Chats in windows of their own.** The button in a chat's title bar
  takes it out of the desktop; the one in the Mac window puts it back. A
  chat is open once: clicking the agent brings its window forward.
  Windows come back after a restart and can stay on top. Files open the
  same way.
- **Sessions, Media and Projects in windows of their own**, from app
  version 0.15, the same way as chats. Their selection, filters and
  search go along both ways. Projects with unsaved changes, and Media
  while something is being made, stay where they are until that is
  done. "Open card" from the inbox reaches Projects in its own window.
- **Terminals in Terminal.** The terminal icon and tmux sessions, also
  those on SSH resources, open in the Mac's Terminal. The app connects
  them through the somora server, so the Mac needs no SSH access. Hold
  Option to open one in the web desktop instead.
- **The menu bar** shows whether the server answers, who is working and
  who has something unread. The number counts agents with something
  unread or a question. Each agent has a submenu with its recent
  sessions, as on the desktop tile.
- **Notifications** for replies, questions and the inbox, but not for
  the chat in front, nor for what agents say to each other.
- **Your Mac as a machine for agents**, if you want that. See
  [Use this Mac with agents](#use-this-mac-with-agents).

Links to other sites open in your browser.

## Install

The app needs a Mac with Apple silicon and macOS 26 or later.

1. Download it from `https://somora.ai/download/mac`. It is a zip with
   `somora.app` inside, signed and checked by Apple.
2. Move `somora.app` into Applications and open it.

On a Mac, the somora installer offers the same download at its end
([Setup](setup.md)).

## Sign in

The app needs a somora server of version 2026.1221.4 or later. With an
older server it says so and how to update: `somora update` on the
server's computer. The app connects again by itself afterwards.

The app asks for the server's address and its key. On the server,
`somora key` shows the key. The link from `somora key link` can be
pasted as the address; it carries the key. The key is kept in a file
only you can read: `~/Library/Application Support/ai.somora.mac/keys.json`.

Use HTTPS if you can ([Setup](setup.md#https-via-tailscale)). Over plain
HTTP the desktop window shares six connections among all its chats, as
in any browser.

### No server yet

**Install somora on this Mac…** in the same window runs the official
installer in Terminal. It asks questions on the way: Homebrew may want
your Mac's password, and the setup assistant asks which models to use.

The app waits meanwhile. As soon as somora runs on this Mac, it reads
the key from `~/.somora/server.key` and connects by itself. When the
assistant ends without starting somora, because no model was chosen
yet, run `somora setup` in Terminal again.

**Remove somora from this Mac…** in the menu bar's menu (from app
version 0.15), shown when somora is set up on this Mac, stops the server and keeps it from
starting at login. Its files stay, with your agents' memory and
sessions; installing again brings it back as it was. To delete
everything, remove `~/.somora` and run `npm uninstall -g somora`
afterwards. That cannot be undone.

## Use this Mac with agents

**somora > Use This Mac with Agents…** pairs the Mac with the server.
Agents then see it as a [resource](resources.md) under the name you give
it, beside the SSH resources, and use the same tools. It needs no SSH
access to the Mac and works while the app is open.

You decide in that window what agents may use, for all of them at once:

| Level | Agents can |
|---|---|
| Nothing | see that the Mac is there |
| Files | read, search and write what your user can reach |
| Files and commands | also run commands, as you would in Terminal |
| Files, commands and screen | also see and use the windows of your apps |

A command can do whatever you can do in Terminal, so the last two levels
give your agents your user account. The screen level needs Accessibility
and Screen Recording in System Settings. ⌃⌥⌘. stops agents at once,
whatever app is in front. [Resources](resources.md#using-the-screen)
explains the screen level, [Security](security.md#a-macs-screen) its
limits.

**Full Disk Access** is optional. Without it, macOS asks once for each
protected place an agent's file or command opens, such as Desktop,
Documents, Downloads or another drive. Some places, such as Mail and
Safari's data, stay closed. The same window shows whether somora has it
and opens the right page of System Settings.

- **Pause** in the menu bar stops what is running and refuses everything
  else until you allow it again. Background commands and tmux sessions
  go on; the same window lists them, each with a button to stop it.
- **Agent Activity on This Mac** lists who did what and when. Contents
  of files and output are not kept.
- The level is kept on the Mac and the app checks it, not the server.
- The connection has to be encrypted: HTTPS, Tailscale, or a server on
  the same Mac. Over plain HTTP the app refuses to pair.
- tmux sessions on the Mac need tmux (`brew install tmux`). What
  background commands write is in `~/Library/Logs/somora`.

**Stop Using This Mac** in the same window ends the pairing on both
sides.

## Updates

The app asks once, at its second start, whether it may look for new
versions by itself, once a day. **somora > Check for Updates
Automatically** changes that later; **Check for Updates…** looks now.
A new version is offered in a window, or, if you let the app download
updates by itself, installed when you quit it. macOS keeps the
permissions you gave the app.

The request goes to `https://somora.ai/api/mac/appcast.xml` and names
only the app's version, the macOS version and the CPU type, for example
`somora-mac/0.12 (macOS 27.2.1; arm64)`.
[The daily update check](setup.md#the-daily-update-check) says what
somora.ai keeps of it.

## Remove

Quit the app and move `somora.app` to the Trash. Its settings and keys
are in `~/Library/Application Support/ai.somora.mac` and in the
preferences of `ai.somora.mac` (`defaults delete ai.somora.mac`). Stop
using the Mac with agents first, or the server lists it until you remove
the resource there.

## See also

- [Web client](web.md): the desktop the app shows
- [Resources](resources.md): what agents do on a paired Mac
- [Security](security.md): what the levels open up
- [Setup](setup.md): the installer and the daily update check
