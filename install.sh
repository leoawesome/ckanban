#!/usr/bin/env bash
# ckanban installer (macOS).
#   curl -fsSL https://ckanban.dev/install | bash
# Env: CKANBAN_VERSION=0.1.0 (default: latest)  CKANBAN_BIN_DIR=~/.local/bin  CKANBAN_NO_DAEMON=1 (skip launchd)
#      CKANBAN_NO_MENUBAR=1 (skip the menu bar app, ~/Applications/ckanban status.app)
# The binary is checked against the release's SHA256SUMS before it is installed
# (CKANBAN_DOWNLOAD_URL / CKANBAN_SUMS_URL override both URLs, e.g. for testing).
set -euo pipefail

REPO="leoawesome/ckanban"
BIN_DIR="${CKANBAN_BIN_DIR:-$HOME/.local/bin}"
VERSION="${CKANBAN_VERSION:-latest}"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "ckanban currently supports macOS only."
case "$(uname -m)" in
  arm64) ARCH="arm64" ;;
  # A Terminal running under Rosetta reports x86_64 on Apple Silicon: still install the native build.
  x86_64) [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = "1" ] && ARCH="arm64" || ARCH="x64" ;;
  *) die "Unsupported CPU: $(uname -m)" ;;
esac

ASSET="ckanban-darwin-${ARCH}"
if [ "$VERSION" = "latest" ]; then
  URL="https://github.com/${REPO}/releases/latest/download/${ASSET}"
else
  URL="https://github.com/${REPO}/releases/download/v${VERSION#v}/${ASSET}"
fi

URL="${CKANBAN_DOWNLOAD_URL:-$URL}"
SUMS_URL="${CKANBAN_SUMS_URL:-${URL%/*}/SHA256SUMS}"
bold "Installing ckanban (${VERSION}, darwin-${ARCH})"
mkdir -p "$BIN_DIR"
TMP="$(mktemp -t ckanban)"
SUMS="$(mktemp -t ckanban-sums)"
trap 'rm -f "$TMP" "$SUMS"' EXIT
curl -fL --progress-bar -o "$TMP" "$URL" || die "Download failed: $URL"
curl -fsSL -o "$SUMS" "$SUMS_URL" || die "Couldn't download the checksums ($SUMS_URL), so the binary can't be verified. Nothing was installed."
WANT="$(awk -v f="$ASSET" '$2 == f || $2 == "*" f { print $1; exit }' "$SUMS")"
[ -n "$WANT" ] || die "SHA256SUMS has no entry for $ASSET. Nothing was installed."
GOT="$(shasum -a 256 "$TMP" | awk '{ print $1 }')"
[ "$GOT" = "$WANT" ] || die "Checksum mismatch for $ASSET: expected $WANT, got $GOT. The download may be corrupt or tampered with. Nothing was installed."
echo "✓ Checksum verified"
chmod 755 "$TMP"
xattr -d com.apple.quarantine "$TMP" 2>/dev/null || true
mv "$TMP" "$BIN_DIR/ckanban"
rm -f "$SUMS"
trap - EXIT
echo "✓ Installed $BIN_DIR/ckanban ($("$BIN_DIR/ckanban" --version))"

missing=0
command -v claude >/dev/null 2>&1 || { warn "Claude Code not found. Install it and sign in: https://claude.com/claude-code"; missing=1; }
# A new Mac has a /usr/bin/git placeholder that only works once Apple's developer tools are installed.
if ! command -v git >/dev/null 2>&1 || { [ "$(command -v git)" = "/usr/bin/git" ] && ! xcode-select -p >/dev/null 2>&1; }; then
  warn "git not found (optional): tickets will edit your folder directly. To get version history, run: xcode-select --install"
fi
command -v gh >/dev/null 2>&1 || warn "gh (GitHub CLI) not found (optional): only needed to open pull requests (brew install gh && gh auth login)"

# The menu bar app (what every board is doing, from the Mac's menu bar): checked against the same SHA256SUMS. An
# older release without it, or a failed download, only skips it.
MENU_ZIP="ckanban-status.zip"
MENU_APP="$HOME/Applications/ckanban status.app"
install_menu_app() {
  local want zip dir got
  want="$(curl -fsSL "$SUMS_URL" 2>/dev/null | awk -v f="$MENU_ZIP" '$2 == f || $2 == "*" f { print $1; exit }')" || return 0
  [ -n "$want" ] || return 0
  zip="$(mktemp -t ckanban-status)"; dir="$(mktemp -d -t ckanban-status)"
  if ! curl -fsSL -o "$zip" "${URL%/*}/$MENU_ZIP"; then warn "Couldn't download the menu bar app; the board works without it."; rm -rf "$zip" "$dir"; return 0; fi
  got="$(shasum -a 256 "$zip" | awk '{ print $1 }')"
  if [ "$got" != "$want" ]; then warn "Checksum mismatch for the menu bar app: not installed."; rm -rf "$zip" "$dir"; return 0; fi
  ditto -x -k "$zip" "$dir" && [ -d "$dir/ckanban status.app" ] || { warn "Couldn't unpack the menu bar app."; rm -rf "$zip" "$dir"; return 0; }
  pkill -x ckanban-status 2>/dev/null || true
  mkdir -p "$HOME/Applications"
  rm -rf "$MENU_APP"
  mv "$dir/ckanban status.app" "$MENU_APP"
  xattr -dr com.apple.quarantine "$MENU_APP" 2>/dev/null || true
  rm -rf "$zip" "$dir"
  echo "✓ Installed the menu bar app ($MENU_APP)"
}
[ -n "${CKANBAN_NO_MENUBAR:-}" ] || install_menu_app

if [ -z "${CKANBAN_NO_DAEMON:-}" ]; then
  "$BIN_DIR/ckanban" install
  # Its first start turns "Open at login" on; the user can untick it in its menu.
  [ -d "$MENU_APP" ] && open "$MENU_APP" 2>/dev/null || true
  sleep 1
  open "http://localhost:7777" 2>/dev/null || true
fi

CKANBAN="ckanban"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH. Add this to ~/.zshrc:  export PATH=\"$BIN_DIR:\$PATH\""; CKANBAN="$BIN_DIR/ckanban" ;;
esac

echo
if [ -n "${CKANBAN_NO_DAEMON:-}" ]; then
  bold "Done. Start the board with: $CKANBAN install"
else
  bold "Done. Board: http://localhost:7777"
fi
echo "Update later with: $CKANBAN update"
[ "$missing" = 0 ] || [ -n "${CKANBAN_NO_DAEMON:-}" ] || warn "Install Claude Code (above), then run: $CKANBAN restart"
