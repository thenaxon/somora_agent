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
  -destination 'platform=macOS,arch=arm64' -derivedDataPath ./build build -quiet
app="$PWD/build/Build/Products/$configuration/somora.app"
if [[ ${SIGN:-} == developer-id ]]; then
  [[ -f $DEVID_KEYCHAIN ]] || { echo "no Developer ID keychain: $DEVID_KEYCHAIN" >&2; exit 1; }
  security unlock-keychain -p "$(<"$DEVID_PASSWORD")" "$DEVID_KEYCHAIN"
  # codesign builds the chain to Apple's root from the search list only:
  # the keychain joins it for this build and the list is put back after.
  saved=("${(@f)$(security list-keychains -d user | sed -e 's/^ *"//' -e 's/"$//')}")
  trap 'security list-keychains -d user -s "${saved[@]}"' EXIT
  security list-keychains -d user -s "${saved[@]}" "$DEVID_KEYCHAIN"
  sign=(codesign --force --options runtime --timestamp --keychain "$DEVID_KEYCHAIN" --sign "$DEVID_NAME")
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
