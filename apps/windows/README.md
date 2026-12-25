# somora for Windows

A Windows app for a [somora](../../README.md) server: a port of the
[Mac app](../macos/README.md), with the same protocols, texts and behaviour.

So far there is only the logic without a user interface. The app itself, the
terminal helper and what "use this PC with agents" needs from Windows follow.
What was ported from where, and where it differs, is in
[PORTING.md](PORTING.md).

## Build

Needs the .NET 10 SDK. The logic builds on Windows and on Linux.

```bash
dotnet build
```

Warnings are errors.

## Check

```bash
dotnet test
```

This takes about half a minute: some tests wait for time limits, one after the
other. On Linux they start real commands, terminals and background jobs. On
Windows those are skipped until their Windows side is written.

## Where things are

| Folder | Holds |
|---|---|
| `src/Somora.Core` | Logic without a user interface |
| `src/Somora.Core/Device` | This machine as one that agents can use |
| `src/Somora.Core/Platform` | What the logic needs from the system, as interfaces |
| `src/Somora.Core/Platform/Windows` | Their Windows side; what is missing says so when it is called |
| `src/Somora.Core/Platform/Posix` | Their Linux side, for the tests |
| `tests/Somora.Core.Tests` | Tests |

The other side of the bridge between page and app is `web/src/lib/mac-app.ts`,
and of the pairing `src/clients/` and `src/machines/client.ts`.
