#!/bin/sh
# wisp installer — https://github.com/caesarnine/wisp
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/caesarnine/wisp/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/caesarnine/wisp/main/install.sh | sh -s -- --join wisp1_...

set -eu

REPO="${WISP_REPO:-caesarnine/wisp}"
VERSION="${WISP_VERSION:-latest}"
INSTALL_DIR="${WISP_INSTALL_DIR:-$HOME/.local/bin}"
JOIN_TICKET=""
NODE_NAME=""
PORT="7420"
INSTALL_SERVICE="0"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --join)
      JOIN_TICKET="${2:-}"
      shift 2
      ;;
    --node-name)
      NODE_NAME="${2:-}"
      shift 2
      ;;
    --port)
      PORT="${2:-7420}"
      shift 2
      ;;
    --version)
      VERSION="${2:-latest}"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="${2:-$HOME/.local/bin}"
      shift 2
      ;;
    --service)
      INSTALL_SERVICE="1"
      shift 1
      ;;
    -h|--help)
      cat <<'EOF'
wisp installer

Options:
  --join <ticket>       Start wisp daemon (if not running) and pair using a wisp1_... ticket
  --node-name <name>    Node name when starting the daemon (with --join or --service)
  --port <port>         Local HTTP/WS port when starting the daemon (default: 7420)
  --service             Install and start wisp as a background service (LaunchAgent / systemd)
  --version <tag>       Specific release tag (e.g. v0.5.0+managers.1), default: latest
  --install-dir <dir>   Target binary directory (default: ~/.local/bin)
EOF
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      exit 1
      ;;
  esac
done

say() {
  printf '==> %s\n' "$*"
}

err() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

detect_target() {
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Darwin) os_part="apple-darwin" ;;
    Linux) os_part="unknown-linux-gnu" ;;
    *) err "unsupported OS: $os (build from source with: cargo install --git https://github.com/$REPO.git wisp-cli)" ;;
  esac

  case "$arch" in
    arm64|aarch64) arch_part="aarch64" ;;
    x86_64|amd64) arch_part="x86_64" ;;
    *) err "unsupported CPU architecture: $arch" ;;
  esac

  printf '%s-%s' "$arch_part" "$os_part"
}

verify_sha256() {
  file="$1"
  expected="$2"
  if command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  else
    err "install shasum or sha256sum to verify the Wisp download"
  fi
  if [ "$actual" != "$expected" ]; then
    err "SHA256 mismatch for $file (expected $expected, got $actual)"
  fi
}

install_from_release() {
  target="$1"
  asset="wisp-${target}.tar.gz"
  if [ "$VERSION" = "latest" ]; then
    base_url="https://github.com/${REPO}/releases/latest/download"
  else
    release_tag="$(printf '%s' "$VERSION" | sed 's/+/%2B/g')"
    base_url="https://github.com/${REPO}/releases/download/${release_tag}"
  fi

  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT INT TERM

  say "Downloading prebuilt wisp (${target})..."
  if ! curl -fsSL "${base_url}/${asset}" -o "${tmp_dir}/${asset}" 2>/dev/null; then
    rm -rf "$tmp_dir"
    trap - EXIT INT TERM
    return 1
  fi

  curl -fsSL "${base_url}/${asset}.sha256" -o "${tmp_dir}/${asset}.sha256" ||
    err "could not download the checksum for $asset"
  expected="$(awk '{print $1}' "${tmp_dir}/${asset}.sha256")"
  [ -n "$expected" ] || err "empty checksum for $asset"
  verify_sha256 "${tmp_dir}/${asset}" "$expected"
  say "Verified SHA256 checksum."

  tar -xzf "${tmp_dir}/${asset}" -C "$tmp_dir" || err "could not unpack $asset"
  mkdir -p "$INSTALL_DIR" || err "could not create $INSTALL_DIR"
  if [ -f "${tmp_dir}/wisp" ]; then
    bin_found="${tmp_dir}/wisp"
  else
    bin_found="$(find "$tmp_dir" -maxdepth 2 -type f -name wisp | head -n 1 || true)"
    [ -n "$bin_found" ] || err "downloaded archive did not contain a wisp binary"
  fi
  install -m 755 "$bin_found" "${INSTALL_DIR}/wisp" || err "could not install wisp in $INSTALL_DIR"

  rm -rf "$tmp_dir"
  trap - EXIT INT TERM
  return 0
}

install_from_cargo() {
  if ! command -v cargo >/dev/null 2>&1; then
    if [ -x "$HOME/.cargo/bin/cargo" ]; then
      PATH="$HOME/.cargo/bin:$PATH"
      export PATH
    else
      err "no prebuilt release found for this platform and cargo is not installed. Install Rust via https://rustup.rs and re-run."
    fi
  fi

  if [ -f "./crates/wisp-cli/Cargo.toml" ]; then
    say "Building wisp from local checkout with cargo..."
    cargo install --path crates/wisp-cli --force
  else
    say "No prebuilt release published yet — building wisp from source via cargo..."
    cargo install --git "https://github.com/${REPO}.git" wisp-cli --force
  fi

  if [ -x "$HOME/.cargo/bin/wisp" ]; then
    mkdir -p "$INSTALL_DIR"
    if [ "$INSTALL_DIR" != "$HOME/.cargo/bin" ]; then
      cp -f "$HOME/.cargo/bin/wisp" "${INSTALL_DIR}/wisp"
      chmod 755 "${INSTALL_DIR}/wisp"
    fi
  fi
}

main() {
  command -v curl >/dev/null 2>&1 || err "curl is required"
  command -v tar >/dev/null 2>&1 || err "tar is required"

  target="$(detect_target)"
  if ! install_from_release "$target"; then
    # An arbitrary source checkout cannot satisfy a request for a specific tag.
    [ "$VERSION" = latest ] || err "could not download Wisp $VERSION for $target"
    install_from_cargo
  fi

  WISP_BIN="${INSTALL_DIR}/wisp"
  [ -x "$WISP_BIN" ] || WISP_BIN="$(command -v wisp || true)"
  [ -x "$WISP_BIN" ] || err "wisp binary not found after installation"

  say "Installed wisp to ${WISP_BIN}"
  "$WISP_BIN" --version || true

  case ":${PATH}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
      printf '\nAdd %s to your PATH:\n' "$INSTALL_DIR"
      printf '  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
      ;;
  esac

  if [ "$INSTALL_SERVICE" = "1" ]; then
    say "Installing wisp background service..."
    if [ -n "$NODE_NAME" ]; then
      "$WISP_BIN" service install --bind "127.0.0.1:${PORT}" --node-name "$NODE_NAME"
    else
      "$WISP_BIN" service install --bind "127.0.0.1:${PORT}"
    fi
  fi

  if [ -n "$JOIN_TICKET" ]; then
    mkdir -p "$HOME/.wisp"
    if ! curl -fsS "http://127.0.0.1:${PORT}/api/info" >/dev/null 2>&1; then
      say "Starting wisp daemon on 127.0.0.1:${PORT}..."
      if [ -n "$NODE_NAME" ]; then
        nohup "$WISP_BIN" daemon --bind "127.0.0.1:${PORT}" --node-name "$NODE_NAME" >"$HOME/.wisp/daemon.log" 2>&1 </dev/null &
      else
        nohup "$WISP_BIN" daemon --bind "127.0.0.1:${PORT}" >"$HOME/.wisp/daemon.log" 2>&1 </dev/null &
      fi
      i=0
      while [ "$i" -lt 30 ]; do
        if curl -fsS "http://127.0.0.1:${PORT}/api/info" >/dev/null 2>&1; then
          break
        fi
        i=$((i + 1))
        sleep 0.5
      done
    fi
    say "Pairing with machine..."
    "$WISP_BIN" --daemon "http://127.0.0.1:${PORT}" join "$JOIN_TICKET"
  else
    printf '\nNext steps:\n'
    printf '  wisp           # start wisp & open Web UI\n'
    printf '  wisp doctor    # check Claude, Codex, Pi & LAN/Tailscale setup\n'
    printf '  wisp setup     # guided install / sign-in for coding agents\n'
  fi
}

main
