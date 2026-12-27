#!/bin/bash
# Verify exactly what someone gets after extracting or copying the release.
set -euo pipefail
case "${1:-}" in
    --preview|--notarize|--zip) ;;
    *) echo "Usage: $0 --preview | --notarize | --zip [DIRECTORY]" >&2; exit 2 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
dist="$(cd "${2:-$here/.build/dist}" && pwd)"
image="$dist/Wisp-macOS.dmg"
version="$(awk -F'"' '/^version = "/ {print $2; exit}' "$here/../../Cargo.toml")"
stage="$(mktemp -d "${TMPDIR:-/tmp}/wisp-install.XXXXXX")"
mount="$stage/image"
mounted=0
cleanup() {
    if [[ $mounted == 1 ]]; then hdiutil detach -quiet "$mount" || return 1; fi
    rm -rf "$stage"
}
trap cleanup EXIT
app="$stage/My Applications/Wisp.app"
mkdir "$stage/My Applications"
if [[ "$1" == --zip ]]; then
    zip="Wisp-$version-macOS.zip"
    (cd "$dist" && shasum -a 256 "$zip" | diff - "$zip.sha256")
    ditto -x -k "$dist/$zip" "$stage/My Applications"
    for item in "$app" "$app/Contents/Helpers/wisp"; do
        codesign --verify --strict --all-architectures \
            -R='anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' "$item"
    done
    xcrun stapler validate "$app"
else
    (cd "$dist" && shasum -a 256 Wisp-macOS.dmg | diff - Wisp-macOS.dmg.sha256)
    hdiutil verify -quiet "$image"
    if [[ "$1" == --notarize ]]; then
        codesign --verify --strict "$image"
        xcrun stapler validate "$image"
        spctl --assess --type open --context context:primary-signature --verbose "$image"
    fi
    mkdir "$mount"
    hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$mount" "$image"
    mounted=1
    test "$(readlink "$mount/Applications")" = /Applications
    ditto "$mount/Wisp.app" "$app"
    hdiutil detach -quiet "$mount"
    mounted=0
fi

contents="$app/Contents"
codesign --verify --strict --deep --all-architectures "$app"
for file in MacOS/Wisp Helpers/wisp; do
    lipo "$contents/$file" -verify_arch arm64 x86_64
done
test "$(plutil -extract CFBundleIdentifier raw "$contents/Info.plist")" = pub.binal.wisp.mac
test "$(plutil -extract CFBundleVersion raw "$contents/Info.plist")" = "$version"
test "$(plutil -extract CFBundleShortVersionString raw "$contents/Info.plist")" = "$version"
for file in Interface.js Continuity.js Wisp.icns; do test -s "$contents/Resources/$file"; done
if [[ "$1" != --preview ]]; then
    spctl --assess --type execute --verbose "$app"
else
    echo "Preview only. The ad-hoc signatures do not establish a developer identity."
fi
test "$("$contents/MacOS/Wisp" --version)" = "Wisp $version"
test "$("$contents/Helpers/wisp" --version)" = "wisp $version"
echo "Verified Wisp $version and its bundled host on $(uname -m)."
if [[ "${WISP_TEST_UI:-0}" == 1 ]]; then
    WISP_TEST_APP="$app" "$here/test.sh"
fi
