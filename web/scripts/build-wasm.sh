#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WASM_CRATE="$ROOT_DIR/crates/wisp-wasm"
OUT_DIR="$ROOT_DIR/web/src/wasm"

export PATH="$HOME/.local/bin:$PATH"

if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "error: wasm-bindgen CLI not found on PATH" >&2
  exit 1
fi

# Apple's Xcode Clang lacks the wasm32 target required by `ring`; auto-select Homebrew LLVM on macOS.
if [[ "$(uname -s)" == "Darwin" && -z "${CC_wasm32_unknown_unknown:-}" ]]; then
  for llvm_bin in /opt/homebrew/opt/llvm/bin /usr/local/opt/llvm/bin; do
    if [[ -x "$llvm_bin/clang" ]]; then
      export CC_wasm32_unknown_unknown="$llvm_bin/clang"
      if [[ -z "${AR_wasm32_unknown_unknown:-}" && -x "$llvm_bin/llvm-ar" ]]; then
        export AR_wasm32_unknown_unknown="$llvm_bin/llvm-ar"
      fi
      break
    fi
  done
  if [[ -z "${CC_wasm32_unknown_unknown:-}" ]]; then
    echo "error: Apple Clang lacks wasm32 target support (needed by ring). Install Homebrew LLVM: brew install llvm" >&2
    exit 1
  fi
fi

echo "==> Building crates/wisp-wasm for wasm32-unknown-unknown (release)…"
# Keep local checkout and registry paths out of the browser's panic messages.
# Cargo's unit separator preserves paths containing spaces.
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
if [[ -d "$cargo_home" ]]; then
  cargo_home="$(cd "$cargo_home" && pwd -P)"
fi
flags="${CARGO_ENCODED_RUSTFLAGS:-}"
if [[ "$flags" != *getrandom_backend=* ]]; then
  flags=$'--cfg\037getrandom_backend="wasm_js"'${flags:+$'\037'"$flags"}
fi
flags+=$'\037'"--remap-path-prefix=$ROOT_DIR=/wisp"
flags+=$'\037'"--remap-path-prefix=$cargo_home=/cargo"
CARGO_ENCODED_RUSTFLAGS="$flags" \
  cargo build \
    --locked \
    --manifest-path "$WASM_CRATE/Cargo.toml" \
    --target wasm32-unknown-unknown \
    --release

mkdir -p "$OUT_DIR"

echo "==> Running wasm-bindgen…"
wasm-bindgen \
  --target web \
  --weak-refs \
  --out-dir "$OUT_DIR" \
  "$WASM_CRATE/target/wasm32-unknown-unknown/release/wisp_wasm.wasm"

if command -v wasm-opt >/dev/null 2>&1; then
  echo "==> Running wasm-opt -Os…"
  wasm-opt \
    --enable-nontrapping-float-to-int \
    --enable-bulk-memory \
    --enable-sign-ext \
    --enable-mutable-globals \
    -Os \
    "$OUT_DIR/wisp_wasm_bg.wasm" \
    -o "$OUT_DIR/wisp_wasm_bg.wasm"
fi

ls -lh "$OUT_DIR/wisp_wasm_bg.wasm"
gzip -c "$OUT_DIR/wisp_wasm_bg.wasm" | wc -c | awk '{printf "    gzipped: %.1f KB\n", $1/1024}'
