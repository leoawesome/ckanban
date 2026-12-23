#!/bin/bash
# Build of the Rust server at rust/target/release/ckanban-rs (the path launchd runs), signed on macOS with a fixed local
# certificate.
#
#   scripts/build-rust.sh [extra cargo args]          light build (cargo profile `local`), e.g. scripts/build-rust.sh --locked
#   scripts/build-rust.sh --full [extra cargo args]   the full release build (opt-level 3, thin LTO), as a release ships
#
# The light build is what landings on main run: the `local` profile in rust/Cargo.toml (release without the link-time
# pass, incremental), so a one-line change rebuilds in well under a minute instead of 5 to 15. cargo writes it to
# rust/target/local/ckanban-rs; it is signed there under a temporary name and moved onto rust/target/release/ckanban-rs
# in one step, so the running daemon's file is never half written. Published releases never use this script: they
# come from `bun scripts/build-bin.ts` (cargo build --release), which keeps the full settings.
#
# Why the signing: the linker only gives the binary an ad-hoc signature, and macOS privacy settings (Desktop,
# Documents, ...) remember an ad-hoc binary by its exact code hash. Every build then looks like a new app and macOS asks
# again ("ckanban-rs would like to access files in your Desktop folder"). Signed with one fixed certificate and a fixed
# identifier, the binary keeps the same designated requirement across builds, so one "Allow" sticks.
#
# The first run on a Mac creates the certificate "ckanban local signing" (self-signed, code signing only) in the login
# keychain; later runs reuse it. Signing never fails the build: if it can't be done, the ad-hoc build stays and a
# warning says why. Not on macOS: no signing at all.
#
# After a light build in the main folder (not in a ticket's copy) it removes the quick-build output rust/target/debug
# when nothing there was written for 24 hours; see clear_old_debug below. A failed clean-up never fails the build.
#
# Settings:
#   CARGO                  the cargo command (default ~/.cargo/bin/cargo, else cargo on PATH)
#   CKANBAN_SIGN_IDENTITY  the certificate name (default "ckanban local signing")
#   CKANBAN_SIGN=0         skip signing
#   CKANBAN_FULL_BUILD=1   same as --full (for callers that run this script without arguments, e.g. bun run speedcheck)
set -u

FULL="${CKANBAN_FULL_BUILD:-0}"
ARGS=()
for a in "$@"; do
  if [ "$a" = "--full" ]; then FULL=1; else ARGS+=("$a"); fi
done

REPO="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$REPO/rust/target/release/ckanban-rs"
IDENTITY="${CKANBAN_SIGN_IDENTITY:-ckanban local signing}"
IDENTIFIER="io.ckanban.rs"

if [ -z "${CARGO:-}" ]; then
  if [ -x "$HOME/.cargo/bin/cargo" ]; then CARGO="$HOME/.cargo/bin/cargo"; else CARGO="cargo"; fi
fi

warn() { printf 'build-rust: warning: %s\n' "$*" >&2; }

# Is the identity in a keychain? Without -v: a self-signed certificate counts as untrusted, and -v hides those.
have_identity() {
  /usr/bin/security find-identity -p codesigning 2>/dev/null | grep -Fq "\"$IDENTITY\""
}

# One-time setup: a self-signed code signing certificate and key, imported into the login keychain so codesign may
# use the key without asking.
create_identity() {
  local tmp keychain pass
  tmp="$(mktemp -d)" || return 1
  keychain="$(/usr/bin/security default-keychain -d user 2>/dev/null | tr -d ' "')"
  [ -n "$keychain" ] || keychain="$HOME/Library/Keychains/login.keychain-db"
  pass="ckanban-$$-$RANDOM"
  cat >"$tmp/cert.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $IDENTITY
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
EOF
  # macOS's openssl is LibreSSL; a Homebrew OpenSSL 3 needs -legacy so `security import` can read the p12.
  local legacy=""
  if openssl version 2>/dev/null | grep -q '^OpenSSL 3'; then legacy="-legacy"; fi
  if openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$tmp/cert.cnf" \
      -keyout "$tmp/key.pem" -out "$tmp/cert.pem" >/dev/null 2>&1 &&
    openssl pkcs12 -export $legacy -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -name "$IDENTITY" \
      -out "$tmp/id.p12" -passout "pass:$pass" >/dev/null 2>&1 &&
    /usr/bin/security import "$tmp/id.p12" -k "$keychain" -P "$pass" -T /usr/bin/codesign >/dev/null; then
    rm -rf "$tmp"
    return 0
  fi
  rm -rf "$tmp"
  return 1
}

# sign <file>
sign() {
  local file="$1"
  [ "$(uname -s)" = "Darwin" ] || return 0
  [ "${CKANBAN_SIGN:-1}" = "0" ] && return 0
  if ! have_identity; then
    printf 'build-rust: creating the local signing certificate "%s" (once per Mac)...\n' "$IDENTITY"
    if ! command -v openssl >/dev/null 2>&1 || ! create_identity || ! have_identity; then
      warn "couldn't create the signing certificate \"$IDENTITY\"; $file keeps its ad-hoc signature, so macOS may ask for folder access again after each build."
      return 0
    fi
  fi
  if /usr/bin/codesign --force --sign "$IDENTITY" --identifier "$IDENTIFIER" "$file"; then
    printf 'build-rust: signed %s as %s with "%s"\n' "$BIN" "$IDENTIFIER" "$IDENTITY"
  else
    warn "codesign failed; $BIN keeps its ad-hoc signature, so macOS may ask for folder access again after each build."
    # A failed --force can leave the file unsigned; put the ad-hoc signature back so it still runs.
    /usr/bin/codesign --force --sign - "$file" >/dev/null 2>&1 || true
  fi
  return 0
}

# A Unix socket path may be at most 104 bytes on macOS. A compiler wrapper set in the user's own cargo config (sccache)
# puts a socket under TMPDIR when it starts its server, and a board run's temp folder is longer than that allows
# ("path must be shorter than SUN_LEN"). Under a long TMPDIR, cargo runs with /tmp: a folder that stays, because a
# server started here keeps using it after the build.
T="${TMPDIR:-}"
if [ "${#T}" -gt 60 ] && [ -d /tmp ] && [ -w /tmp ]; then export TMPDIR=/tmp/; fi
# A stamp next to the binary says which rust/ it was built from, so `bun run test` in a ticket copy with the same
# rust/ can reuse it instead of compiling (scripts/test-server.ts). Removed before the build, written after signing,
# and only when rust/ has no uncommitted or untracked changes: a binary newer than its stamp is never trusted.
STAMP="$BIN.stamp"
rm -f "$STAMP"
# Prints "tree <hash>" and "rustc <version>" for a clean rust/, nothing otherwise.
source_id() {
  local tree rustc_v
  command -v git >/dev/null 2>&1 || return 0
  [ -z "$(git -C "$REPO" status --porcelain --untracked-files=all -- rust 2>/dev/null)" ] || return 0
  tree="$(git -C "$REPO" rev-parse HEAD:rust 2>/dev/null)" || return 0
  if [ -x "$HOME/.cargo/bin/rustc" ]; then rustc_v="$(cd "$REPO/rust" && "$HOME/.cargo/bin/rustc" -V 2>/dev/null)"; else rustc_v="$(cd "$REPO/rust" && rustc -V 2>/dev/null)"; fi
  [ -n "$tree" ] && [ -n "$rustc_v" ] || return 0
  printf 'tree %s\nrustc %s\n' "$tree" "$rustc_v"
}
# Taken before the build and checked again after it: rust/ edited or pulled during the build gets no stamp.
SOURCE_BEFORE="$(source_id)"
write_stamp() {
  [ -n "$SOURCE_BEFORE" ] && [ "$(source_id)" = "$SOURCE_BEFORE" ] || return 0
  printf '%s\n' "$SOURCE_BEFORE" >"$STAMP.tmp" && mv -f "$STAMP.tmp" "$STAMP"
}

# clear_old_debug: rust/target/debug is left by quick builds and tests, grows to 13 GB and nothing else clears it.
# Runs in a subshell, so the locks below go when it ends. Touches only target/debug, never release or local.
# Not `cargo clean --profile dev`: it doesn't wait for a running build, which then fails (tried with cargo 1.100).
clear_old_debug() (
  debug="$REPO/rust/target/debug"
  # A ticket's copy is a git worktree: its .git is a file. Only the main folder has a .git directory.
  [ -d "$REPO/.git" ] || exit 0
  [ -d "$debug" ] && [ ! -L "$debug" ] && [ ! -L "$REPO/rust/target" ] || exit 0
  # Something to remove besides the lock files that stay?
  [ -n "$(/usr/bin/find "$debug" -mindepth 1 -maxdepth 1 ! -name '.cargo*lock' -print -quit 2>/dev/null)" ] || exit 0
  # Hold cargo's own locks while checking and removing. A build in progress has them: leave everything then. A build
  # that starts now waits for us. The lock files stay, so that build and the next one still lock the same files.
  # The locks belong to the open files, so they outlive the perl process that takes them.
  [ -f "$debug/.cargo-lock" ] || exit 0
  exec 7<"$debug/.cargo-lock" || exit 0
  fds=7
  if [ -f "$debug/.cargo-build-lock" ]; then exec 8<"$debug/.cargo-build-lock" || exit 0; fds="$fds 8"; fi
  if [ -f "$debug/.cargo-artifact-lock" ]; then exec 9<"$debug/.cargo-artifact-lock" || exit 0; fds="$fds 9"; fi
  # shellcheck disable=SC2086
  /usr/bin/perl -e 'use Fcntl ":flock"; for (@ARGV) { open(my $f, "<&=", $_) or exit 1; flock($f, LOCK_EX | LOCK_NB) or exit 1 }' $fds 2>/dev/null || exit 0
  # Stops at the first new file. An unreadable folder counts as new.
  recent="$(/usr/bin/find "$debug" -mmin -1440 -print -quit 2>/dev/null)" || exit 0
  [ -z "$recent" ] || exit 0
  # cargo lets go of its locks while the tests or the server it built are running.
  running="$(ps -axww -o command= 2>/dev/null)" || exit 0
  case "$running" in *"$debug/"*) exit 0 ;; esac
  kb="$(du -sk "$debug" 2>/dev/null | cut -f1)"
  if /usr/bin/find "$debug" -mindepth 1 -maxdepth 1 ! -name '.cargo*lock' -exec rm -rf {} + 2>/dev/null; then
    printf 'build-rust: removed old quick-build output in rust/target/debug (nothing new for 24 hours), freed %s MB\n' "$((${kb:-0} / 1024))"
  else
    warn "couldn't remove all of the old quick-build output in $debug; the build itself is fine."
  fi
  exit 0
)

# ${ARGS[@]+...}: bash 3.2 (macOS) treats an empty array as unset under set -u.
if [ "$FULL" = "1" ]; then
  printf 'build-rust: full release build (opt-level 3, thin LTO)\n'
  (cd "$REPO/rust" && "$CARGO" build --release ${ARGS[@]+"${ARGS[@]}"}) || exit $?
  [ -f "$BIN" ] || exit 0  # e.g. `--help` or a build of another package only
  sign "$BIN"
else
  printf 'build-rust: light build (profile local; scripts/build-rust.sh --full for the release settings)\n'
  (cd "$REPO/rust" && "$CARGO" build --profile local ${ARGS[@]+"${ARGS[@]}"}) || exit $?
  # Another package, or `--help`: nothing of ours to move.
  case " ${ARGS[*]-} " in *" -p "* | *" --package"* | *" -h "* | *" --help "*) exit 0 ;; esac
  LOCAL_BIN="$REPO/rust/target/local/ckanban-rs"
  [ -f "$LOCAL_BIN" ] || exit 0
  mkdir -p "$(dirname "$BIN")" || exit 1
  # A copy (not a hard link) so the next build, which rewrites target/local in place, never touches the running file.
  cp -f "$LOCAL_BIN" "$BIN.new" || exit 1
  sign "$BIN.new"
  mv -f "$BIN.new" "$BIN" || exit 1
fi
# Only a plain build of the server (extra args like --locked are fine; a feature or another package isn't).
case " ${ARGS[*]-} " in *" --features"* | *" -p "* | *" --package"*) ;; *) write_stamp ;; esac
STATUS=$?
[ "$FULL" = "1" ] || clear_old_debug || true
exit "$STATUS"
