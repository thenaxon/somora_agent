#!/bin/zsh
# Gets ripgrep, which the app brings along for searching files, into
# Tools/. One version, checked; not in the repository.
set -e
cd "${0:A:h}/.."
version=16.0.0
sum=5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1
name=ripgrep-$version-aarch64-apple-darwin
[[ -x Tools/rg && "$(<Tools/version)" == $version ]] && exit 0
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/rg.tar.gz" "https://github.com/BurntSushi/ripgrep/releases/download/$version/$name.tar.gz"
print -r -- "$sum  $work/rg.tar.gz" | shasum -a 256 -c - > /dev/null
tar -xzf "$work/rg.tar.gz" -C "$work"
mkdir -p Tools
cp "$work/$name/rg" Tools/rg
cp "$work/$name/LICENSE-MIT" Tools/ripgrep-LICENSE
print -r -- $version > Tools/version
