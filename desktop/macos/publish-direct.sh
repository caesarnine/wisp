#!/bin/bash
# Finish a prepared GitHub draft without storing Apple credentials in CI.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
version="$(awk -F'"' '/^version = "/ {print $2; exit}' "$here/../../Cargo.toml")"
if [[ "$#" != 1 || "${GITHUB_EVENT_NAME:-}" != workflow_dispatch || "${GITHUB_REF:-}" != refs/heads/main ||
      ! "${WISP_ZIP_SHA256:-}" =~ ^[0-9a-f]{64}$ || ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Run Release on main with the verified ZIP SHA-256." >&2
    exit 2
fi
cd "$1"
tag="${WISP_RELEASE_TAG:-v$version}"
if [[ "$tag" != "v$version" ]]; then
    build="${tag#*+}"
    if [[ "$tag" != "v$version+"* || ! "$build" =~ ^[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*$ ]]; then
        echo "Expected v$version with optional SemVer build metadata." >&2
        exit 2
    fi
fi
zip="Wisp-$version-macOS.zip"
repo="repos/$GITHUB_REPOSITORY"
draft="$(gh api "$repo/releases?per_page=100" | jq -er --arg tag "$tag" '
    [.[] | select(.draft and .tag_name == $tag)] | select(length == 1) | .[0].id')"
release="$repo/releases/$draft"

check_draft() {
    # Refuse to reuse a tag or release a build from an outdated main.
    test "$(gh api "$repo/git/ref/heads/main" --jq .object.sha)" = "$GITHUB_SHA" || return 1
    gh api "$repo/git/matching-refs/tags/$tag" | jq -e --arg ref "refs/tags/$tag" \
        'all(.[]; .ref != $ref)' >/dev/null || return 1
    gh api "$release" | jq -e --arg tag "$tag" --arg sha "$GITHUB_SHA" '
        select(.draft and (.prerelease | not) and .tag_name == $tag and
            (.target_commitish == "main" or .target_commitish == $sha) and
            (.body | length) > 0 and (.name | length) > 0)'
}

metadata="$(check_draft)"
for name in "$zip" "$zip.sha256"; do
    id="$(jq -er --arg name "$name" '.assets[] | select(.name == $name and .state == "uploaded") | .id' <<< "$metadata")"
    gh api "$repo/releases/assets/$id" -H 'Accept: application/octet-stream' > "$name"
done
test "$(shasum -a 256 "$zip" | cut -d' ' -f1)" = "$WISP_ZIP_SHA256"
env -u GH_TOKEN WISP_TEST_UI=1 "$here/verify.sh" --zip "$PWD"

# A retry can complete a partial upload but can never replace a file.
files=("$zip" "$zip.sha256")
missing=()
for archive in wisp-{aarch64,x86_64}-{apple-darwin,unknown-linux-gnu}.tar.gz; do
    shasum -a 256 "$archive" | diff - "$archive.sha256"
    for name in "$archive" "$archive.sha256"; do
        files+=("$name")
        if ! jq -e --arg name "$name" 'any(.assets[]; .name == $name)' <<< "$metadata" >/dev/null; then
            missing+=("$name")
        fi
    done
done
if (( ${#missing[@]} )); then
    gh release upload "$tag" "${missing[@]}" --repo "$GITHUB_REPOSITORY"
fi
metadata="$(check_draft)"
test "$(jq '.assets | length' <<< "$metadata")" = "${#files[@]}"
for name in "${files[@]}"; do
    digest="sha256:$(shasum -a 256 "$name" | cut -d' ' -f1)"
    jq -e --arg name "$name" --arg digest "$digest" \
        'any(.assets[]; .name == $name and .state == "uploaded" and .digest == $digest)' \
        <<< "$metadata" >/dev/null
done
gh api --method PATCH "$release" -f target_commitish="$GITHUB_SHA" -F draft=false -f make_latest=true \
    --jq .html_url
