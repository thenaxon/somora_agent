#!/bin/zsh
# Sends a Developer ID build to Apple, staples the ticket and packs it.
# Usage: SIGN=developer-id scripts/build.sh Release && scripts/notarize.sh
# Writes build/dist/somora-<version>.zip, the file to hand out.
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
xcrun notarytool submit "$work/upload.zip" "${notary[@]}" --wait --timeout 30m --output-format json > "$work/result.json"
status=$(/usr/bin/plutil -extract status raw "$work/result.json")
id=$(/usr/bin/plutil -extract id raw "$work/result.json")
if [[ $status != Accepted ]]; then
  echo "Apple says: $status ($id)" >&2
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
