#!/bin/zsh
# Makes a self-signed certificate for this app, once, in a keychain of its
# own. macOS ties permissions to the signature: signed with the same
# certificate, a new build keeps them. It is for this Mac only; an app for
# others needs a Developer ID.
# Nothing of the login keychain, the keychain list or the trust settings
# changes. To undo: security delete-keychain <the keychain below>.
set -e
cd "${0:A:h}/.."
source scripts/signing.zsh
if [[ -f $SIGN_KEYCHAIN ]]; then echo "already there: $SIGN_KEYCHAIN"; exit 0; fi
mkdir -p -m 700 "${SIGN_PASSWORD:h}"
umask 077
openssl rand -hex 24 > "$SIGN_PASSWORD"
password=$(<"$SIGN_PASSWORD")
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cat > "$work/cert.cnf" <<CNF
[req]
distinguished_name = name
x509_extensions = extensions
prompt = no
[name]
CN = $SIGN_NAME
[extensions]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
CNF
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$work/cert.cnf" -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
/usr/bin/openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -name "$SIGN_NAME" -passout "pass:$password" -out "$work/cert.p12"
security create-keychain -p "$password" "$SIGN_KEYCHAIN"
security set-keychain-settings "$SIGN_KEYCHAIN"
security import "$work/cert.p12" -k "$SIGN_KEYCHAIN" -P "$password" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$SIGN_KEYCHAIN" >/dev/null
echo "made: $SIGN_KEYCHAIN"
