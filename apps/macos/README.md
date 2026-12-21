# somora for Mac

A Mac app for a [somora](../../README.md) server. It shows
the web desktop in a Mac window and adds what a browser cannot do:

- **Chats in windows of their own.** The button in a chat's title bar takes it
  out of the desktop; the one in the Mac window puts it back. A chat is open
  once: clicking the agent brings its window forward. Windows come back after a
  restart and can stay on top. Files open the same way.
- **Terminals in Terminal.** The terminal icon and tmux sessions, also those on
  SSH resources, open in the Mac's Terminal. The app's helper connects through
  the somora server, so the Mac needs no SSH access. Hold Option to open one in
  the web desktop instead.
- **The menu bar** shows whether the server answers, who is working and who has
  something unread.
- **Notifications** for replies, questions and the inbox, but not for the chat
  in front, nor for what agents say to each other.
- **Your Mac as a machine for agents**, if you want that. See below.

Links to other sites open in your browser.

**Updates.** The app asks once whether it may look for new versions by itself,
once a day. **somora > Check for Updates Automatically** changes that, **Check
for Updates…** looks now. The request names only the app's version and macOS
([what somora.ai sees](../../docs/setup.md#the-daily-update-check)).

## Sign in

The app asks for the server's address and its key (`somora key` on the server).
Without a server, **Install somora on this Mac…** in the same window runs the
official installer in Terminal and connects as soon as somora runs.
The link from `somora key link` can be pasted as the address; it carries the
key. The key is kept in a file only you can read:
`~/Library/Application Support/ai.somora.mac/keys.json`.

The server must be a somora that knows the app (`/web/?view=chat`). With an
older one the desktop works, but chats cannot leave it.

Use HTTPS if you can. Over plain HTTP the desktop window shares six connections
among all its chats, as in any browser; chats in windows of their own have
their own connections.

## Use this Mac with agents

**somora > Use This Mac with Agents…** pairs the Mac with the server. Agents
then see it as a resource under the name you give it, beside the SSH resources,
and use the same tools: files, search and commands. It needs no SSH access to
the Mac and works while the app is open.

You decide in that window what agents may use, for all of them at once:

| Level | Agents can |
|---|---|
| Nothing | see that the Mac is there |
| Files | read, search and write what your user can reach |
| Files and commands | also run commands, as you would in Terminal |
| Files, commands and screen | also see and use the windows of your apps |

A command can do whatever you can do in Terminal, so the last two levels give
your agents your user account. The screen level needs Accessibility and Screen
Recording in System Settings; ⌃⌥⌘. stops agents at once, whatever app is in
front. See [Resources](../../docs/resources.md#using-the-screen) and
[Security](../../docs/security.md#a-macs-screen). Pausing in the menu bar stops what is running and
refuses everything else until you allow it again. Background commands and tmux
sessions go on, also after the app has quit. The same window lists them, each
with a button to stop it.

- The menu bar shows who is working on the Mac right now. **Agent Activity on
  This Mac** lists who did what and when; contents of files and output are not
  kept.
- The level is kept on the Mac and the app checks it, not the server.
- The connection has to be encrypted: HTTPS, Tailscale, or a server on the same
  Mac. Over plain HTTP the app refuses to pair.
- Agents can start background commands and tmux sessions here. tmux has to be
  installed (`brew install tmux`). Opening such a session in the app attaches
  Terminal to it directly, without the way through the server.
- What background commands write is in `~/Library/Logs/somora`.
- macOS counts what agents start as the app while it runs. After it has quit,
  background commands no longer have its permissions, for example for Documents.
- One Mac can be paired and an SSH resource at the same time.

## Build

Needs a Mac with Apple silicon, macOS 26 and Xcode 27.

```bash
scripts/signing-setup.sh      # once: a certificate for this Mac
scripts/build.sh Release
open build/Build/Products/Release
```

Copy `somora.app` to Applications before the first start, because macOS ties
permissions to signature and place.

The first build downloads [ripgrep](https://github.com/BurntSushi/ripgrep), which
the app brings along for searching files.

The certificate keeps the permissions you give the app (notifications,
microphone) through new builds.

`scripts/build.sh` uses `/Applications/Xcode-27.3.app` unless `DEVELOPER_DIR`
names another Xcode.

The first build also downloads Cua's `cua-driver`, a pinned version checked
against its checksum, which the app uses for the screen level.

### For others

An app other people download has to be signed with a Developer ID and checked
by Apple (notarized), or macOS will not open it.

```bash
SIGN=developer-id scripts/build.sh Release   # signs with the Developer ID
scripts/notarize.sh                          # sends it to Apple, packs build/dist/somora-<version>.zip
```

Both read where the certificate and the notary key are from
`scripts/signing.zsh`: a keychain of its own, so a build over SSH can use it.

## Check

```bash
xcrun swift test                                   # the logic without a window
scripts/self-check.sh <server-url> <key-file>      # the debug build, played through
```

The self check sends messages. Use a test server with the agents `ada` and
`bob` whose model answers "Echo: " and the message, not a server you work with.

## Where things are

| Folder | Holds |
|---|---|
| `Sources/Core` | Logic without a user interface, with tests |
| `Sources/Somora` | The app |
| `Sources/SomoraTerminal` | The helper that runs in Terminal |
| `Config`, `Resources` | Info.plist, entitlements, icons |

The other side of the bridge between page and app is `web/src/lib/mac-app.ts`,
and of the pairing `src/clients/` and `src/machines/client.ts`.
