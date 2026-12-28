#!/bin/zsh
# Builds the app. Usage: [SIGN=developer-id] scripts/build.sh [Debug|Release]
# Signed with the certificate of scripts/signing-setup.sh when it is there,
# else ad hoc; then macOS forgets permissions with every build.
# SIGN=developer-id signs with the Developer ID instead, with a timestamp,
# ready for scripts/notarize.sh.
set -e
cd "${0:A:h}/.."
source scripts/signing.zsh
scripts/fetch-rg.sh
scripts/fetch-cua.sh
scripts/fetch-sparkle.sh
configuration=${1:-Debug}
: ${DEVELOPER_DIR:=/Applications/Xcode-27.3.app/Contents/Developer}
export DEVELOPER_DIR
xcodebuild -project Somora.xcodeproj -scheme Somora -configuration "$configuration" \
  -destination 'platform=macOS,arch=arm64' -derivedDataPath ./build build -quiet ARCHS=arm64 ONLY_ACTIVE_ARCH=NO
app="$PWD/build/Build/Products/$configuration/somora.app"
# Apple silicon only: Sparkle and cua-driver come as universal binaries.
for f in "$app"/Contents/Helpers/*(N) "$app"/Contents/Frameworks/Sparkle.framework/Versions/B/{Autoupdate,Sparkle,Updater.app/Contents/MacOS/Updater}; do
  if [[ $(lipo -archs "$f" 2>/dev/null) == *x86_64* ]]; then lipo -thin arm64 "$f" -output "$f.thin" && mv "$f.thin" "$f"; fi
done
if [[ ${SIGN:-} == developer-id ]]; then
  [[ -f $DEVID_KEYCHAIN ]] || { echo "no Developer ID keychain: $DEVID_KEYCHAIN" >&2; exit 1; }
  security unlock-keychain -p "$(<"$DEVID_PASSWORD")" "$DEVID_KEYCHAIN"
  # codesign builds the chain to Apple's root from the search list only,
  # and fails (errSecInternalComponent) when a locked keychain is in it, as
  # the login keychain can be in an SSH session: for this build the
  # list is this keychain alone, and it is put back after.
  saved=("${(@f)$(security list-keychains -d user | sed -e 's/^ *"//' -e 's/"$//')}")
  trap 'security list-keychains -d user -s "${saved[@]}"' EXIT
  security list-keychains -d user -s "$DEVID_KEYCHAIN"
  sign=(codesign --force --options runtime --timestamp --sign "$DEVID_NAME")
elif [[ -f $SIGN_KEYCHAIN ]]; then
  security unlock-keychain -p "$(<"$SIGN_PASSWORD")" "$SIGN_KEYCHAIN"
  sign=(codesign --force --options runtime --timestamp=none --keychain "$SIGN_KEYCHAIN" --sign "$SIGN_NAME")
fi
if (( ${+sign} )); then
  # From the inside out.
  $sign "$app/Contents/Helpers/somora-terminal"
  $sign "$app/Contents/Helpers/rg"
  # No entitlements: Cua must not send Apple events (design §5).
  $sign "$app/Contents/Helpers/cua-driver"
  sparkle="$app/Contents/Frameworks/Sparkle.framework"
  $sign "$sparkle/Versions/B/Autoupdate"
  $sign "$sparkle/Versions/B/Updater.app"
  $sign "$sparkle"
  $sign --entitlements Config/Somora.entitlements "$app"
fi
codesign --verify --deep --strict "$app"
echo "built: $app"
