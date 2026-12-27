#!/bin/bash
# Real AppKit and WKWebView, isolated from the user's database, cookies and agents.
set -euo pipefail
cd "$(dirname "$0")"
if [[ -z "${WISP_TEST_APP:-}" && ! -x .build/Wisp.app/Contents/Helpers/wisp ]]; then ./build.sh; fi
bundle="${WISP_TEST_APP:-$PWD/.build/Wisp.app}"
app="$bundle/Contents"
codesign --verify --strict --deep --all-architectures "$bundle"
mkdir -p .build/Modules
xcrun swiftc -parse-as-library -swift-version 5 -target "$(uname -m)-apple-macosx13.0" \
    -module-cache-path .build/Modules -import-objc-header Sources/System.h \
    Sources/{LocalHost,Application,WorkspaceWindow,WorkspaceWeb}.swift Tests/Run.swift -o .build/WispTests
temp="$(mktemp -d "${TMPDIR:-/tmp}/wisp-mac.XXXXXX")"
temp="$(cd "$temp" && pwd -P)"
cleanup() {
    if [[ -s "$temp/host.pid" ]]; then
        pid="$(cat "$temp/host.pid")"
        if [[ "$(ps -p "$pid" -o command=)" == "$app/Helpers/wisp up --no-open --bind 127.0.0.1:"*" --local-only --node-name studio" ]]; then
            kill -TERM "$pid" 2>/dev/null || true
        fi
    fi
    rm -rf "$temp"
}
trap cleanup EXIT
mkdir "$temp/home" "$temp/home/.local" "$temp/home/.local/bin"
# Simulate cold CLI probes. The daemon binds its port before diagnostics
# finish, so the first /api/info times out even though the process is healthy.
for name in claude codex; do
    cat > "$temp/home/.local/bin/$name" <<'EOF'
#!/bin/sh
marker="$HOME/.${0##*/}-checked"
if [ ! -f "$marker" ]; then
    touch "$marker"
    sleep 1.6
fi
exit 1
EOF
    chmod +x "$temp/home/.local/bin/$name"
done
cat > "$temp/start" <<'EOF'
#!/bin/sh
echo "$$" > "$HOME/../host.pid"
exec "$TEST_HOST" "$@" --local-only --node-name studio
EOF
chmod +x "$temp/start"
# Never inherit a real agent key, relay or personal remote URL.
env -i HOME="$temp/home" CFFIXED_USER_HOME="$temp/home" SHELL=/bin/sh PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    WISP_CODEX_BIN="$temp/home/.local/bin/codex" WISP_CLAUDE_BIN="$temp/home/.local/bin/claude" \
    TEST_HOST="$app/Helpers/wisp" WISP_SHOTS="${WISP_SHOTS:-}" \
    .build/WispTests "$temp" "$app/Resources"
