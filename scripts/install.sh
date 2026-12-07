#!/usr/bin/env sh
set -eu

REPO="${PI_REPO:-patlux/pi}"
VERSION="${PI_VERSION:-latest}"
INSTALL_ROOT="${PI_INSTALL_DIR:-$HOME/.local/share/pi-perf}"
BIN_DIR="${PI_BIN_DIR:-$HOME/.local/bin}"

os="$(uname -s)"
arch="$(uname -m)"

case "$os" in
  Darwin) os_part="darwin" ;;
  Linux) os_part="linux" ;;
  *)
    echo "Unsupported OS: $os (download manually from https://github.com/$REPO/releases)" >&2
    exit 1
    ;;
esac

case "$arch" in
  arm64|aarch64) arch_part="arm64" ;;
  x86_64|amd64) arch_part="x64" ;;
  *)
    echo "Unsupported architecture: $arch" >&2
    exit 1
    ;;
esac

asset="pi-${os_part}-${arch_part}.tar.gz"
if [ "$VERSION" = "latest" ]; then
  base_url="https://github.com/$REPO/releases/latest/download"
else
  case "$VERSION" in
    v*) tag="$VERSION" ;;
    *) tag="v$VERSION" ;;
  esac
  base_url="https://github.com/$REPO/releases/download/$tag"
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

echo "Downloading $asset from $REPO ($VERSION)..."
curl -fsSL "$base_url/$asset" -o "$tmp_dir/$asset"
curl -fsSL "$base_url/SHA256SUMS" -o "$tmp_dir/SHA256SUMS"

expected_sha="$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp_dir/SHA256SUMS")"
if [ -z "$expected_sha" ]; then
  echo "Checksum entry for $asset not found in SHA256SUMS" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  actual_sha="$(sha256sum "$tmp_dir/$asset" | awk '{ print $1 }')"
elif command -v shasum >/dev/null 2>&1; then
  actual_sha="$(shasum -a 256 "$tmp_dir/$asset" | awk '{ print $1 }')"
else
  echo "Neither sha256sum nor shasum found; cannot verify download integrity" >&2
  exit 1
fi

if [ "$actual_sha" != "$expected_sha" ]; then
  echo "SHA-256 mismatch for $asset (expected $expected_sha, got $actual_sha)" >&2
  exit 1
fi

mkdir -p "$tmp_dir/extract" "$BIN_DIR"
tar -xzf "$tmp_dir/$asset" -C "$tmp_dir/extract"

rm -rf "$INSTALL_ROOT"
mkdir -p "$(dirname "$INSTALL_ROOT")"
mv "$tmp_dir/extract/pi" "$INSTALL_ROOT"

tmp_wrapper="$BIN_DIR/.pi.tmp.$$"
cat > "$tmp_wrapper" <<EOF
#!/usr/bin/env sh
export MIMALLOC_PURGE_DELAY="\${MIMALLOC_PURGE_DELAY:-0}"
exec "$INSTALL_ROOT/pi" "\$@"
EOF
chmod +x "$tmp_wrapper"
mv -f "$tmp_wrapper" "$BIN_DIR/pi"

echo "Installed pi (performance fork) to $BIN_DIR/pi"
"$BIN_DIR/pi" --version
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "Add $BIN_DIR to your PATH to run 'pi' directly." ;;
esac
