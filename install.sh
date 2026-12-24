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
# Claude Code refuses to run as root. Another AI may work, so this only says so.
if [ "$OS" = "linux" ] && [ "$(id -u)" = "0" ]; then
  warn "You are root. Claude refuses to work as root. Make a normal user and install there:"
  echo "    useradd -m -s /bin/bash ckanban"
  echo "    su - ckanban -c 'curl -fsSL https://ckanban.dev/install | bash'"
fi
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
# One AI is enough. Gemini's command is `agy`.
command -v claude >/dev/null 2>&1 || command -v codex >/dev/null 2>&1 || command -v agy >/dev/null 2>&1 || command -v grok >/dev/null 2>&1 ||
  { warn "No AI found. Install one of these and sign in: Claude Code (https://claude.com/claude-code), Codex (https://developers.openai.com/codex/cli), Gemini (https://antigravity.google) or Grok (https://x.ai/cli)"; missing=1; }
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
MENU_INSTALLED=0
# Match existing releases too. Never follow a link to identify someone else's folder as ours.
is_menu_app() {
  local app="$1" info="$1/Contents/Info.plist" exe="$1/Contents/MacOS/ckanban-status"
  [ ! -L "$app" ] && [ ! -L "$app/Contents" ] && [ ! -L "$app/Contents/MacOS" ] &&
    [ ! -L "$info" ] && [ -f "$info" ] && [ ! -L "$exe" ] && [ -f "$exe" ] && [ -x "$exe" ] &&
    [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$info" 2>/dev/null)" = io.ckanban.status ] &&
    [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$info" 2>/dev/null)" = ckanban-status ]
}
install_menu_app() {
  local want zip dir got
  want="$(curl -fsSL "$SUMS_URL" 2>/dev/null | awk -v f="$MENU_ZIP" '$2 == f || $2 == "*" f { print $1; exit }')" || return 0
  [ -n "$want" ] || return 0
  zip="$(mktemp -t ckanban-status)"; dir="$(mktemp -d -t ckanban-status)"
  if ! curl -fsSL -o "$zip" "${URL%/*}/$MENU_ZIP"; then warn "Couldn't download the menu bar app; the board works without it."; rm -rf "$zip" "$dir"; return 0; fi
  got="$(shasum -a 256 "$zip" | awk '{ print $1 }')"
  if [ "$got" != "$want" ]; then warn "Checksum mismatch for the menu bar app: not installed."; rm -rf "$zip" "$dir"; return 0; fi
  ditto -x -k "$zip" "$dir" && is_menu_app "$dir/ckanban status.app" || { warn "Couldn't unpack the menu bar app."; rm -rf "$zip" "$dir"; return 0; }
  xattr -dr com.apple.quarantine "$dir/ckanban status.app" 2>/dev/null || true
  if [ ! -L "$HOME/Applications" ] && is_menu_app "$MENU_APP"; then
    pkill -x ckanban-status 2>/dev/null || true
    rm -rf "$MENU_APP"
  elif [ -L "$HOME/Applications" ] || [ -e "$MENU_APP" ] || [ -L "$MENU_APP" ]; then
    warn "Left $MENU_APP alone because it isn't a known ckanban app."
    rm -rf "$zip" "$dir"
    return 0
  fi
  mkdir -p "$HOME/Applications"
  mv "$dir/ckanban status.app" "$MENU_APP"
  rm -rf "$zip" "$dir"
  MENU_INSTALLED=1
  echo "✓ Installed the menu bar app ($MENU_APP)"
}
# The menu bar app is a Mac app.
[ "$OS" = "darwin" ] && [ -z "${CKANBAN_NO_MENUBAR:-}" ] && install_menu_app

BOARD="http://localhost:7777"
# A successful service registration does not mean the daemon is listening yet.
board_up() {
  local attempt
  for ((attempt=0; attempt<20; attempt++)); do
    if curl -fs --noproxy localhost --max-time 2 "$BOARD/api/health" | grep -q '"claude":' &&
       curl -fs --noproxy localhost --max-time 2 -o /dev/null "$BOARD/"; then
      return 0
    fi
    sleep 1
  done
  return 1
}

STARTED=1
if [ -z "${CKANBAN_NO_DAEMON:-}" ]; then
  OUT="$("$BIN_DIR/ckanban" install)" || { echo "$OUT"; die "ckanban install failed (see above)."; }
  echo "$OUT"
  # The service reports its configured port. Linux may have no user service.
  BOARD_URL="$(printf '%s\n' "$OUT" | sed -n 's/^Board: //p' | head -1)"
  [ -n "$BOARD_URL" ] && BOARD="$BOARD_URL"
  if [ -n "$BOARD_URL" ] && board_up; then
    if [ "$OS" = "darwin" ]; then
      # Its first start turns "Open at login" on; the user can untick it in its menu.
      [ "$MENU_INSTALLED" = 1 ] && [ ! -L "$HOME/Applications" ] && is_menu_app "$MENU_APP" && open "$MENU_APP" 2>/dev/null || true
      open "$BOARD" 2>/dev/null || true
    else
      xdg-open "$BOARD" >/dev/null 2>&1 || true
    fi
  elif [ "$OS" = "darwin" ]; then
    die "Installed ckanban, but the board did not respond at $BOARD. Check ${CKANBAN_HOME:-$HOME/.claude-kanban}/daemon.log and try $BIN_DIR/ckanban fix."
  else
    STARTED=0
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
  if [ -n "${SSH_CONNECTION:-}" ]; then
    PORT="${BOARD##*:}"
    echo "From your own computer: ssh -L $PORT:localhost:$PORT you@server, then open $BOARD"
  fi
fi
echo "Update later with: $CKANBAN update"
[ "$missing" = 0 ] || [ -n "${CKANBAN_NO_DAEMON:-}" ] || warn "Install one of the AIs above and sign in, then run: $CKANBAN $([ "$STARTED" = 0 ] && echo start || echo restart)"
