# Where the certificate of scripts/signing-setup.sh is.
SIGN_NAME="somora for Mac (local)"
SIGN_KEYCHAIN="$HOME/Library/Keychains/somora-signing.keychain-db"
SIGN_PASSWORD="$HOME/Library/Application Support/somora-signing/password"

# Developer ID, for an app others may run (scripts/build.sh with
# SIGN=developer-id, then scripts/notarize.sh). A keychain of its own,
# so a build over SSH can open it; the login keychain stays shut there.
# The name is the certificate's, as Apple made it.
DEVID_KEYCHAIN="$HOME/Library/Keychains/somora-developer-id.keychain-db"
DEVID_PASSWORD="$HOME/Library/Application Support/somora-signing/developer-id-password"
DEVID_NAME=$( [[ -f $DEVID_KEYCHAIN ]] && security find-identity -p codesigning "$DEVID_KEYCHAIN" | sed -n 's/.*"\(Developer ID Application: .*\)"$/\1/p' | head -1 )
# App Store Connect API key for notarytool: the .p8 file, and its key id
# and issuer id on two lines.
NOTARY_KEY=$(print -l "$HOME/Library/Application Support/somora-signing/"notary-AuthKey_*.p8(N) | head -1)
NOTARY_IDS="$HOME/Library/Application Support/somora-signing/notary-ids"
# Sparkle's EdDSA key: every update and the feed are signed with it. Its
# public half is SUPublicEDKey in Config/Info.plist.
SPARKLE_KEY="$HOME/Library/Application Support/somora-signing/sparkle/private-key"
