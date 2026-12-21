#!/bin/zsh
# Puts a notarized build into the update feed and signs the feed.
# Usage: scripts/appcast.sh <zip> <download-url> [feed]   (feed: appcast.xml)
# The newest version comes first; the ten newest stay. The feed is signed
# as a whole (SURequireSignedFeed): change it only through this script.
set -e
cd "${0:A:h}/.."
source scripts/signing.zsh
scripts/fetch-sparkle.sh
zip=${1:?zip}; url=${2:?download url}; feed=${3:-appcast.xml}
sign=(Tools/sparkle-bin/sign_update --ed-key-file "$SPARKLE_KEY")
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
/usr/bin/ditto -x -k "$zip" "$work"
plist="$work/somora.app/Contents/Info.plist"
version=$(/usr/libexec/PlistBuddy -c 'Print CFBundleVersion' "$plist")
short=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$plist")
minimum=$(/usr/libexec/PlistBuddy -c 'Print LSMinimumSystemVersion' "$plist")
spctl --assess --type execute "$work/somora.app" || { echo "not notarized: $zip" >&2; exit 1; }
enclosure=$("${sign[@]}" "$zip")
item="    <item>
      <title>somora $short</title>
      <pubDate>$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')</pubDate>
      <sparkle:version>$version</sparkle:version>
      <sparkle:shortVersionString>$short</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>$minimum</sparkle:minimumSystemVersion>
      <enclosure url=\"$url\" $enclosure type=\"application/octet-stream\"/>
    </item>"
# The items there were, without the signature and without this version.
old=()
if [[ -f $feed ]]; then
  python3 - "$feed" "$version" > "$work/items" <<'PY'
import re, sys
text = open(sys.argv[1]).read().split('<!-- sparkle-signatures:')[0]
for m in re.finditer(r'    <item>.*?</item>', text, re.S):
    if f'<sparkle:version>{sys.argv[2]}</sparkle:version>' not in m.group(0):
        print(m.group(0)); print('\0', end='')
PY
  old=("${(@0)$(<"$work/items")}")
fi
{
  print -r -- '<?xml version="1.0" encoding="utf-8"?>'
  print -r -- '<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">'
  print -r -- '  <channel>'
  print -r -- '    <title>somora for Mac</title>'
  print -r -- "$item"
  for o in "${(@)old[1,9]}"; do [[ -n ${o//[[:space:]]/} ]] && print -r -- "${o#$'\n'}"; done
  print -r -- '  </channel>'
  print -r -- '</rss>'
} > "$work/feed.xml"
"${sign[@]}" "$work/feed.xml" > /dev/null
cp "$work/feed.xml" "$feed"
echo "$feed: somora $short ($version) → $url"
