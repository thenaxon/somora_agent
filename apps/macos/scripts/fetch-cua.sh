#!/bin/zsh
# Gets Cua Driver, through which agents see and use windows, into Tools/.
# One version, checked; only the program and its licence texts, not the
# rest of the archive. Not in the repository.
set -e
cd "${0:A:h}/.."
version=0.79.3
sum=9c9e7b97acdd25d3a5f524146fe13177899cff19b5ffe034ea03d8dc87cb585f
name=cua-driver-rs-$version-darwin-arm64
[[ -x Tools/cua-driver && "$(<Tools/cua-version 2>/dev/null)" == $version ]] && exit 0
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/cua.tar.gz" "https://github.com/trycua/cua/releases/download/cua-driver-rs-v$version/$name.tar.gz"
print -r -- "$sum  $work/cua.tar.gz" | shasum -a 256 -c - > /dev/null
tar -xzf "$work/cua.tar.gz" -C "$work"
mkdir -p Tools
cp "$work/$name/cua-driver" Tools/cua-driver
cp "$work/$name/LICENSE" Tools/cua-LICENSE
cp "$work/$name/THIRD_PARTY_NOTICES.md" Tools/cua-THIRD_PARTY_NOTICES.md
print -r -- $version > Tools/cua-version
