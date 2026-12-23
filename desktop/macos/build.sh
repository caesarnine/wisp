#!/bin/bash
# Native local build by default. Release builds combine the same two hosts
# that ship as standalone CLI downloads. No signing credentials are needed here.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$root/desktop/macos/.build/Modules"
stage="$(mktemp -d "$root/desktop/macos/.build/package.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
archs=("$(uname -m)")
if [[ "${1:-}" == --universal && $# == 2 ]]; then
    archs=(arm64 x86_64)
    for cpu in aarch64 x86_64; do
        archive="wisp-$cpu-apple-darwin.tar.gz"
        (cd "$2" && shasum -a 256 "$archive" | diff - "$archive.sha256")
        tar -xOf "$2/$archive" wisp > "$stage/$cpu"
        test "$(lipo -archs "$stage/$cpu")" = "${cpu/aarch64/arm64}"
    done
    host="$stage/wisp"
    lipo -create "$stage/aarch64" "$stage/x86_64" -output "$host"
    chmod 755 "$host"
elif [[ $# -gt 1 || ( $# == 1 && $1 != --install ) ]]; then
    echo "Usage: $0 [--install | --universal ARTIFACT_DIRECTORY]" >&2
    exit 2
elif [[ -n "${WISP_BIN:-}" ]]; then
    host="$(cd "$(dirname "$WISP_BIN")" && pwd)/$(basename "$WISP_BIN")"
else
    cd "$root"
    cargo build --release --locked --package wisp-cli
    host="${CARGO_TARGET_DIR:-target}/release/wisp"
    host="$(cd "$(dirname "$host")" && pwd)/wisp"
fi
cd "$root/desktop/macos"
version="$(awk -F'"' '/^version = "/ { print $2; exit }' "$root/Cargo.toml")"
if [[ -z "$version" || "$("$host" --version)" != "wisp $version" ]]; then
    echo "Expected a Wisp $version host for this checkout. Rebuild or set WISP_BIN to a matching binary." >&2
    exit 1
fi

bundle="$stage/Wisp.app"
contents="$bundle/Contents"
mkdir -p "$contents"/{MacOS,Resources,Helpers}
executables=()
for arch in "${archs[@]}"; do
    xcrun swiftc -O -parse-as-library -swift-version 5 -target "$arch-apple-macosx13.0" \
        -module-cache-path .build/Modules -import-objc-header Sources/System.h Sources/*.swift -o "$stage/Wisp-$arch"
    executables+=("$stage/Wisp-$arch")
done
lipo -create "${executables[@]}" -output "$contents/MacOS/Wisp"

cp Resources/Info.plist "$contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$version" "$contents/Info.plist"
plutil -replace CFBundleVersion -string "$version" "$contents/Info.plist"
cp Resources/{Interface,Continuity}.js "$contents/Resources/"
if [[ ! -e .build/Wisp.icns || Resources/Icon.swift -nt .build/Wisp.icns ]]; then
    mkdir -p "$stage/Wisp.iconset"
    xcrun swift -module-cache-path .build/Modules Resources/Icon.swift "$stage/Wisp.iconset"
    iconutil -c icns -o .build/Wisp.icns "$stage/Wisp.iconset"
fi
cp .build/Wisp.icns "$contents/Resources/"
install -m 755 "$host" "$contents/Helpers/wisp"
codesign --force --sign - --options runtime --identifier pub.binal.wisp.host "$contents/Helpers/wisp"
codesign --force --sign - --options runtime "$bundle"
codesign --verify --deep --strict --all-architectures "$bundle"
test "$("$contents/MacOS/Wisp" --version)" = "Wisp $version"
if [[ -e .build/Wisp.app ]]; then mv .build/Wisp.app "$stage/Previous.app"; fi
mv "$bundle" .build/Wisp.app
echo "Built $PWD/.build/Wisp.app ($version)"
if [[ "${1:-}" == --install ]]; then
    dest="$HOME/Applications/Wisp.app"
    mkdir -p "$HOME/Applications"
    if [[ -L "$dest" || ( -e "$dest" && "$(plutil -extract CFBundleIdentifier raw "$dest/Contents/Info.plist" 2>/dev/null || true)" != pub.binal.wisp.mac ) ]]; then
        echo "Another application already uses $dest. The new build is in .build." >&2
        exit 1
    fi
    if [[ -e "$dest" ]]; then
        if pgrep -f "^$dest/Contents/MacOS/Wisp( |$)" >/dev/null; then
            echo "Quit Wisp before replacing it. Its host can keep running." >&2
            exit 1
        elif [[ $? -ne 1 ]]; then
            echo "Could not check whether the installed app is running." >&2
            exit 1
        fi
    fi
    # Replace the entire bundle. Copying over a live helper in place can
    # invalidate its signature while an agent is running.
    update="$(mktemp -d "$HOME/Applications/.wisp-install.XXXXXX")"
    ditto .build/Wisp.app "$update/Wisp.app"
    codesign --verify --deep --strict "$update/Wisp.app"
    if [[ -e "$dest" ]]; then
        xcrun swift -module-cache-path .build/Modules - "$dest" "$update/Wisp.app" <<'SWIFT'
import Foundation
let target = URL(fileURLWithPath: CommandLine.arguments[1])
let replacement = URL(fileURLWithPath: CommandLine.arguments[2])
_ = try FileManager.default.replaceItemAt(target, withItemAt: replacement)
SWIFT
    else
        mv "$update/Wisp.app" "$dest"
    fi
    rmdir "$update"
    codesign --verify --deep --strict "$dest"
    echo "Installed $dest"
fi
