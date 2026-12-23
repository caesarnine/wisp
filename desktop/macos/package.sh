#!/bin/bash
# Package an already-built universal app. Choose a mode explicitly. A missing
# certificate, failed notarization or invalid signature must stop a release.
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in
    --preview) echo "Packaging an ad-hoc signed preview without Apple notarization." ;;
    --notarize)
        : "${MACOS_CERTIFICATE_P12_BASE64:?Missing Developer ID Application certificate}"
        : "${MACOS_CERTIFICATE_PASSWORD:?Missing certificate password}"
        : "${APPLE_ID:?Missing Apple ID}"
        : "${APPLE_TEAM_ID:?Missing Apple team ID}"
        : "${APPLE_APP_SPECIFIC_PASSWORD:?Missing Apple app-specific password}"
        ;;
    *) echo "Usage: $0 --preview | --notarize" >&2; exit 2 ;;
esac
for file in MacOS/Wisp Helpers/wisp; do
    lipo ".build/Wisp.app/Contents/$file" -verify_arch arm64 x86_64
done
codesign --verify --deep --strict --all-architectures .build/Wisp.app
stage="$(mktemp -d "$PWD/.build/distribute.XXXXXX")"
keychain="$stage/signing.keychain-db"
cleanup() {
    if [[ -f "$keychain" ]]; then security delete-keychain "$keychain"; fi
    rm -rf "$stage"
}
trap cleanup EXIT
mkdir "$stage/volume"
app="$stage/volume/Wisp.app"
image="$stage/Wisp-macOS.dmg"
ditto .build/Wisp.app "$app"
ln -s /Applications "$stage/volume/Applications"
cp "$app/Contents/Resources/Wisp.icns" "$stage/volume/.VolumeIcon.icns"
SetFile -a C "$stage/volume"

if [[ "$1" == --notarize ]]; then
    password="$(openssl rand -hex 32)"
    security create-keychain -p "$password" "$keychain"
    security set-keychain-settings -lut 3600 "$keychain"
    security unlock-keychain -p "$password" "$keychain"
    printf '%s' "$MACOS_CERTIFICATE_P12_BASE64" | base64 -D > "$stage/signing.p12"
    security import "$stage/signing.p12" -k "$keychain" -P "$MACOS_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
    rm "$stage/signing.p12"
    unset MACOS_CERTIFICATE_P12_BASE64 MACOS_CERTIFICATE_PASSWORD
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
    identity="$(security find-identity -v -p codesigning "$keychain" |
        awk -v team="($APPLE_TEAM_ID)" '/"Developer ID Application: / && index($0, team) {print $2}')"
    if [[ ! "$identity" =~ ^[0-9A-Fa-f]{40}$ ]]; then
        echo "Expected exactly one valid Developer ID Application identity for the configured team." >&2
        exit 1
    fi
    sign=(codesign --keychain "$keychain" --force --timestamp --sign "$identity")
    "${sign[@]}" --options runtime --identifier pub.binal.wisp.host "$app/Contents/Helpers/wisp"
    "${sign[@]}" --options runtime "$app"
    codesign --verify --deep --strict --all-architectures "$app"
fi

hdiutil create -quiet -volname Wisp -fs HFS+ -format UDZO -srcfolder "$stage/volume" "$image"
if [[ "$1" == --notarize ]]; then
    "${sign[@]}" --identifier pub.binal.wisp.dmg "$image"
    # The notary service inspects the enclosed app and host in this submission.
    result="$stage/notary.json"
    xcrun notarytool submit "$image" --wait --timeout 40m --output-format json \
        --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" > "$result"
    unset APPLE_APP_SPECIFIC_PASSWORD
    echo "Notary submission $(plutil -extract id raw "$result")"
    if [[ "$(plutil -extract status raw "$result")" != Accepted ]]; then
        echo "Apple did not accept this image. Check the submission log before retrying." >&2
        exit 1
    fi
    xcrun stapler staple "$image"
    xcrun stapler validate "$image"
fi
(cd "$stage" && shasum -a 256 Wisp-macOS.dmg > Wisp-macOS.dmg.sha256)
mkdir -p .build/dist
mv "$image" "$image.sha256" .build/dist/
echo "Created $PWD/.build/dist/Wisp-macOS.dmg"
