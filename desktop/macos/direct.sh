#!/bin/bash
# Local Direct Distribution via the account signed into Xcode. Keep the
# archive across a long notarization review. Only --submit sends the build.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

usage() {
    echo "Usage: $0 --prepare TEAM_ID | --submit ARCHIVE | --export ARCHIVE" >&2
    exit 2
}

check_app() {
    local app="$1" plist="$1/Contents/Info.plist" binary
    test "$(plutil -extract CFBundleIdentifier raw "$plist")" = pub.binal.wisp.mac
    test "$(plutil -extract CFBundleShortVersionString raw "$plist")" = "$version"
    test "$(plutil -extract CFBundleVersion raw "$plist")" = "$version"
    codesign --verify --strict --deep --all-architectures "$app"
    for binary in MacOS/Wisp Helpers/wisp; do
        lipo "$app/Contents/$binary" -verify_arch arm64 x86_64
    done
}

[[ $# == 2 ]] || usage
case "$1" in
    --prepare)
        team="$2"
        [[ "$team" =~ ^[A-Z0-9]{10}$ ]] || usage
        version="$(awk -F'"' '/^version = "/ {print $2; exit}' "$here/../../Cargo.toml")"
        check_app "$here/.build/Wisp.app"
        dir="$(mktemp -d "$here/.build/direct.XXXXXXXX")"
        archive="$dir/Wisp.xcarchive"
        mkdir -p "$archive/Products/Applications"
        ditto "$here/.build/Wisp.app" "$archive/Products/Applications/Wisp.app"
        # Wisp is built with swiftc and Cargo, so assemble the same app
        # archive metadata that Xcode normally creates for a Mac target.
        python3 - "$archive" "$team" "$version" <<'PY'
import datetime, pathlib, plistlib, sys
archive, team, version = sys.argv[1:]
app = dict(ApplicationPath="Applications/Wisp.app", Architectures=["arm64", "x86_64"],
           CFBundleIdentifier="pub.binal.wisp.mac", CFBundleShortVersionString=version,
           CFBundleVersion=version, IconPaths=["Applications/Wisp.app/Contents/Resources/Wisp.icns"],
           SigningIdentity="Sign to Run Locally", Team=team)
now = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
with (pathlib.Path(archive) / "Info.plist").open("xb") as out:
    plistlib.dump(dict(ArchiveVersion=2, ApplicationProperties=app, CreationDate=now,
                       Name="Wisp", SchemeName="Wisp"), out)
PY
        echo "$archive"
        exit 0 ;;
    --submit|--export)
        archive="$(cd "$2" && pwd -P)"
        dir="$(dirname "$archive")"
        info="$archive/Info.plist"
        test "$(plutil -extract ApplicationProperties.ApplicationPath raw "$info")" = Applications/Wisp.app
        test "$(plutil -extract ApplicationProperties.CFBundleIdentifier raw "$info")" = pub.binal.wisp.mac
        team="$(plutil -extract ApplicationProperties.Team raw "$info")"
        version="$(plutil -extract ApplicationProperties.CFBundleVersion raw "$info")"
        [[ "$team" =~ ^[A-Z0-9]{10}$ && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
        check_app "$archive/Products/Applications/Wisp.app" ;;
    *) usage ;;
esac

stage="$(mktemp -d "$dir/stage.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
if [[ "$1" == --submit ]]; then
    if [[ -e "$archive/Submissions" ]] || plutil -extract Distributions xml1 -o - "$info" >/dev/null 2>&1; then
        echo "This archive already has a distribution record. Check Xcode or run --export." >&2
        exit 1
    fi
    identity="$(security find-identity -v -p codesigning |
        awk -v team="($team)" '/"Developer ID Application: / && index($0, team) {print $2}')"
    if [[ ! "$identity" =~ ^[0-9A-Fa-f]{40}$ ]]; then
        echo "Expected one valid Developer ID Application identity for team $team." >&2
        exit 1
    fi
    options="$stage/ExportOptions.plist"
    plutil -create xml1 "$options"
    plutil -insert method -string developer-id "$options"
    plutil -insert destination -string upload "$options"
    plutil -insert signingStyle -string manual "$options"
    plutil -insert signingCertificate -string "$identity" "$options"
    plutil -insert teamID -string "$team" "$options"
    plutil -insert uploadSymbols -bool NO "$options"
    plutil -insert stripSwiftSymbols -bool NO "$options"
    plutil -insert manageAppVersionAndBuildNumber -bool NO "$options"
    xcodebuild -exportArchive -archivePath "$archive" -exportOptionsPlist "$options" -exportPath "$stage/Export"
    echo "Submitted Wisp $version. Keep $archive until notarization finishes."
    exit 0
fi

# Verify a fresh extraction, including the offline ticket, before making
# the ZIP and checksum available. Never fall back to the ad-hoc input.
zip="Wisp-$version-macOS.zip"
if [[ -e "$dir/$zip" || -e "$dir/$zip.sha256" ]]; then
    echo "An export already exists beside the archive. Move it before exporting again." >&2
    exit 1
fi
xcodebuild -exportNotarizedApp -archivePath "$archive" -exportPath "$stage/Export"
cd "$stage"
ditto -c -k --sequesterRsrc --keepParent Export/Wisp.app "$zip"
ditto -x -k "$zip" Unpacked
app="$stage/Unpacked/Wisp.app"
check_app "$app"
for item in "$app" "$app/Contents/Helpers/wisp"; do
    codesign --verify --strict --all-architectures \
        -R="anchor apple generic and certificate leaf[subject.OU] = \"$team\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists" "$item"
done
xcrun stapler validate "$app"
spctl --assess --type execute --verbose "$app"
if command -v syspolicy_check >/dev/null; then syspolicy_check distribution "$app"; fi
shasum -a 256 "$zip" > "$zip.sha256"
mv "$zip" "$zip.sha256" "$dir/"
echo "Verified $dir/$zip"
