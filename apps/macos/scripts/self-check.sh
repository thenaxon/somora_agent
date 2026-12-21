#!/bin/zsh
# Plays through the debug build on a test server (Sources/Somora/SelfCheck.swift).
# Usage: scripts/self-check.sh <server-url> <key-file>
set -e
cd "${0:A:h}/.."
app="$PWD/build/Build/Products/Debug/somora.app"
report=$(mktemp -t somora-check)
open -n -W "$app" --args --server "$1" --key-file "$2" --self-check "$report"
cat "$report"
grep -q ' 0 failed$' "$report" && rm "$report"
