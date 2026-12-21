#!/bin/zsh
# Sends a Developer ID build to Apple, staples the ticket and packs it.
# Usage: SIGN=developer-id scripts/build.sh Release && scripts/notarize.sh
# Writes build/dist/somora-<version>.zip, the file to hand out.
# Apple can take hours (the first time for a new account). When the wait
# runs out, the script says so with the submission's id; run it again as
# scripts/notarize.sh <id> to wait for that one instead of sending anew.
set -e
cd "${0:A:h}/.."
source scripts/signing.zsh
: ${DEVELOPER_DIR:=/Applications/Xcode-27.3.app/Contents/Developer}
export DEVELOPER_DIR
app="$PWD/build/Build/Products/Release/somora.app"
version=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")
codesign -dvv "$app" 2>&1 | grep -q "^Authority=$DEVID_NAME\$" || { echo "not signed with the Developer ID: run SIGN=developer-id scripts/build.sh Release" >&2; exit 1; }
ids=("${(@f)$(<"$NOTARY_IDS")}")
notary=(--key "$NOTARY_KEY" --key-id "${ids[1]}" --issuer "${ids[2]}")
mkdir -p build/dist
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
/usr/bin/ditto -c -k --keepParent "$app" "$work/upload.zip"
if [[ -n ${1:-} ]]; then
  xcrun notarytool wait "$1" "${notary[@]}" --timeout 2h --output-format json > "$work/result.json" || true
else
  xcrun notarytool submit "$work/upload.zip" "${notary[@]}" --wait --timeout 2h --output-format json > "$work/result.json" || true
fi
id=$(/usr/bin/plutil -extract id raw "$work/result.json" 2>/dev/null || true)
outcome=$(/usr/bin/plutil -extract status raw "$work/result.json" 2>/dev/null || true)
if [[ -z $outcome ]]; then
  echo "Apple has not answered yet. Wait for it with: scripts/notarize.sh $id" >&2
  cat "$work/result.json" >&2
  exit 2
fi
if [[ $outcome != Accepted ]]; then
  echo "Apple says: $outcome ($id)" >&2
  xcrun notarytool log "$id" "${notary[@]}" >&2 || true
  exit 1
fi
xcrun stapler staple "$app"
xcrun stapler validate "$app"
spctl --assess --type execute -vv "$app"
out="build/dist/somora-$version.zip"
rm -f "$out"
/usr/bin/ditto -c -k --keepParent "$app" "$out"
echo "notarized: $out ($id)"
