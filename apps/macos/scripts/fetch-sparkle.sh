#!/bin/zsh
# Gets Sparkle, which installs new versions of the app, into Tools/.
# One version, checked. The XPC services are left out: they are for
# sandboxed apps, and this one is not. sign_update, which signs a release
# for the feed, goes to Tools/sparkle-bin. Not in the repository.
set -e
cd "${0:A:h}/.."
version=2.11.1
sum=d1ab0b72bb04127d1bc3c530a65521a69399149c772d18937e4b5a18a73ade98
[[ -d Tools/Sparkle.framework && "$(<Tools/sparkle-version 2>/dev/null)" == $version ]] && exit 0
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/sparkle.tar.xz" "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-$version.tar.xz"
print -r -- "$sum  $work/sparkle.tar.xz" | shasum -a 256 -c - > /dev/null
tar -xf "$work/sparkle.tar.xz" -C "$work"
mkdir -p Tools Tools/sparkle-bin
rm -rf Tools/Sparkle.framework
/usr/bin/ditto "$work/Sparkle.framework" Tools/Sparkle.framework
rm -rf Tools/Sparkle.framework/Versions/B/XPCServices Tools/Sparkle.framework/XPCServices
cp "$work/bin/sign_update" Tools/sparkle-bin/sign_update
cp "$work/LICENSE" Tools/sparkle-LICENSE
print -r -- $version > Tools/sparkle-version
