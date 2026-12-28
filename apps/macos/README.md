# somora for Mac

A Mac app for a [somora](../../README.md) server. It shows
the web desktop in a Mac window and adds what a browser cannot do:

- **Chats in windows of their own.** The button in a chat's title bar takes it
  out of the desktop; the one in the Mac window puts it back. A chat is open
  once: clicking the agent brings its window forward. Windows come back after a
  restart and can stay on top. Files open the same way, and so do Sessions,
  Media and Projects, with their selection, filters and search.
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

How to install, sign in, install somora from the app, use the Mac with agents
and get updates: [Mac app](../../docs/mac-app.md). This page is about building it.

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
