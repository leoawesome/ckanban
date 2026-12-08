#!/usr/bin/env bash
# ckanban installer (macOS and Linux).
#   curl -fsSL https://ckanban.dev/install | bash
# Env: CKANBAN_VERSION=0.1.0 (default: latest)  CKANBAN_BIN_DIR=~/.local/bin  CKANBAN_NO_DAEMON=1 (skip the background
# service: launchd on a Mac, a systemd user service on Linux)
#      CKANBAN_NO_MENUBAR=1 (Mac: skip the menu bar app, ~/Applications/ckanban status.app)
# The binary is checked against the release's SHA256SUMS before it is installed
# (CKANBAN_DOWNLOAD_URL / CKANBAN_SUMS_URL override both URLs, e.g. for testing).
set -euo pipefail

REPO="leoawesome/ckanban"
BIN_DIR="${CKANBAN_BIN_DIR:-$HOME/.local/bin}"
VERSION="${CKANBAN_VERSION:-latest}"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Darwin) OS="darwin" ;;
  Linux) OS="linux" ;;
  *) die "ckanban supports macOS and Linux only." ;;
esac
case "$(uname -m)" in
  arm64|aarch64) ARCH="arm64" ;;
  # A Terminal running under Rosetta reports x86_64 on Apple Silicon: still install the native build.
  x86_64|amd64) [ "$OS" = "darwin" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = "1" ] && ARCH="arm64" || ARCH="x64" ;;
  *) die "Unsupported CPU: $(uname -m)" ;;
esac

ASSET="ckanban-${OS}-${ARCH}"
if [ "$VERSION" = "latest" ]; then
  URL="https://github.com/${REPO}/releases/latest/download/${ASSET}"
else
  URL="https://github.com/${REPO}/releases/download/v${VERSION#v}/${ASSET}"
fi

URL="${CKANBAN_DOWNLOAD_URL:-$URL}"
SUMS_URL="${CKANBAN_SUMS_URL:-${URL%/*}/SHA256SUMS}"
bold "Installing ckanban (${VERSION}, ${OS}-${ARCH})"
mkdir -p "$BIN_DIR"
TMP="$(mktemp "${TMPDIR:-/tmp}/ckanban.XXXXXX")"
SUMS="$(mktemp "${TMPDIR:-/tmp}/ckanban-sums.XXXXXX")"
trap 'rm -f "$TMP" "$SUMS"' EXIT
curl -fL --progress-bar -o "$TMP" "$URL" || die "Download failed: $URL"
curl -fsSL -o "$SUMS" "$SUMS_URL" || die "Couldn't download the checksums ($SUMS_URL), so the binary can't be verified. Nothing was installed."
WANT="$(awk -v f="$ASSET" '$2 == f || $2 == "*" f { print $1; exit }' "$SUMS")"
[ -n "$WANT" ] || die "SHA256SUMS has no entry for $ASSET. Nothing was installed."
if command -v sha256sum >/dev/null 2>&1; then
  GOT="$(sha256sum "$TMP" | awk '{ print $1 }')"
else
  GOT="$(shasum -a 256 "$TMP" | awk '{ print $1 }')"
fi
[ "$GOT" = "$WANT" ] || die "Checksum mismatch for $ASSET: expected $WANT, got $GOT. The download may be corrupt or tampered with. Nothing was installed."
echo "✓ Checksum verified"
chmod 755 "$TMP"
[ "$OS" = "darwin" ] && { xattr -d com.apple.quarantine "$TMP" 2>/dev/null || true; }
mv "$TMP" "$BIN_DIR/ckanban"
rm -f "$SUMS"
trap - EXIT
echo "✓ Installed $BIN_DIR/ckanban ($("$BIN_DIR/ckanban" --version))"

missing=0
command -v claude >/dev/null 2>&1 || { warn "Claude Code not found. Install it and sign in: https://claude.com/claude-code"; missing=1; }
if [ "$OS" = "darwin" ]; then
  # A new Mac has a /usr/bin/git placeholder that only works once Apple's developer tools are installed.
  if ! command -v git >/dev/null 2>&1 || { [ "$(command -v git)" = "/usr/bin/git" ] && ! xcode-select -p >/dev/null 2>&1; }; then
    warn "git not found (optional): tickets will edit your folder directly. To get version history, run: xcode-select --install"
  fi
  command -v gh >/dev/null 2>&1 || warn "gh (GitHub CLI) not found (optional): only needed to open pull requests (brew install gh && gh auth login)"
else
  command -v git >/dev/null 2>&1 || warn "git not found (optional): tickets will edit your folder directly. To get version history, install git (for example: sudo apt install git)"
  command -v gh >/dev/null 2>&1 || warn "gh (GitHub CLI) not found (optional): only needed to open pull requests (https://cli.github.com)"
  command -v ps >/dev/null 2>&1 || warn "ps not found: install it (for example: sudo apt install procps) so the board can watch its runs"
fi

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
# The menu bar app is a Mac app.
[ "$OS" = "darwin" ] && [ -z "${CKANBAN_NO_MENUBAR:-}" ] && install_menu_app

BOARD="http://localhost:7777"
# Linux: whether the board answers at $BOARD (started by the service), trying for up to 10 s.
board_up() {
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    curl -fs -o /dev/null --max-time 2 "$BOARD/api/health" && return 0
    sleep 1
  done
  return 1
}

STARTED=1
if [ -z "${CKANBAN_NO_DAEMON:-}" ]; then
  if [ "$OS" = "darwin" ]; then
    "$BIN_DIR/ckanban" install
    # Its first start turns "Open at login" on; the user can untick it in its menu.
    [ -d "$MENU_APP" ] && open "$MENU_APP" 2>/dev/null || true
    sleep 1
    open "http://localhost:7777" 2>/dev/null || true
  else
    # `ckanban install` prints "Board: <address>" when the service started (another port in config.json counts).
    OUT="$("$BIN_DIR/ckanban" install)" || { echo "$OUT"; die "ckanban install failed (see above)."; }
    echo "$OUT"
    BOARD_URL="$(printf '%s\n' "$OUT" | sed -n 's/^Board: //p' | head -1)"
    [ -n "$BOARD_URL" ] && BOARD="$BOARD_URL"
    if [ -n "$BOARD_URL" ] && board_up; then
      xdg-open "$BOARD" >/dev/null 2>&1 || true
    else
      STARTED=0
    fi
  fi
fi

CKANBAN="ckanban"
RC="~/.zshrc"
[ "$OS" = "linux" ] && RC="~/.bashrc"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH. Add this to $RC:  export PATH=\"$BIN_DIR:\$PATH\""; CKANBAN="$BIN_DIR/ckanban" ;;
esac

echo
if [ -n "${CKANBAN_NO_DAEMON:-}" ]; then
  bold "Done. Start the board with: $CKANBAN install"
elif [ "$STARTED" = 0 ]; then
  bold "Done. Start the board with: $CKANBAN start (keep that terminal open), then open $BOARD"
else
  bold "Done. Board: $BOARD"
fi
echo "Update later with: $CKANBAN update"
[ "$missing" = 0 ] || [ -n "${CKANBAN_NO_DAEMON:-}" ] || warn "Install Claude Code (above), then run: $CKANBAN restart"
