# Installing ckanban — guide for AI assistants

You are helping a user install **ckanban**: a local web kanban board where tickets are worked by AI teammates that run on Claude Code, Codex, Gemini or Grok. Follow these steps in order. Run each command, check its result, and only move on when the check passes. Tell the user briefly what you did at the end.

Supported: **macOS** (Apple Silicon or Intel) and **Linux** (x64 or arm64). If `uname -s` is neither `Darwin` nor `Linux`, stop and tell the user it is not supported yet. Steps that differ say "Mac" or "Linux".

## 1. Check prerequisites

```bash
uname -s && uname -m
for c in claude codex agy grok; do command -v $c; done   # any one of them is enough; agy is Gemini
git --version   # Mac: xcode-select -p must also succeed, else /usr/bin/git is only a placeholder
command -v gh && gh auth status
```

- None of `claude`, `codex`, `agy` (Gemini) and `grok` found → tell the user to install and sign in to one they already pay for, for example Claude Code (https://claude.com/claude-code), then continue. One AI is enough; the board can't run tickets without any.
- `git` missing → optional. Without it, tickets edit the folder directly. If the user wants version history (each ticket works in its own copy of the folder), suggest `xcode-select --install` on a Mac (they accept the dialog themselves), or their package manager on Linux (for example `sudo apt install git`, which the user runs).
- `gh` missing or not logged in → optional. Without it the board cannot open pull requests. Suggest `brew install gh && gh auth login` on a Mac, or https://cli.github.com on Linux (interactive; the user must run the login themselves).

## 2. Install

```bash
curl -fsSL https://ckanban.dev/install | bash
```

This downloads the `ckanban` binary to `~/.local/bin/ckanban`, installs the background service, starts it, and opens http://localhost:7777. On a Mac the service is a launchd agent (`~/Library/LaunchAgents/io.ckanban.daemon.plist`), and the install also puts the menu bar app in `~/Applications/ckanban status.app` and starts it (it opens at login from then on; the user can untick that in its menu). On Linux the service is a systemd user service (`~/.config/systemd/user/ckanban.service`) and there is no menu bar app.

Linux without systemd (`systemctl --user` doesn't work, common in containers): the install finishes and says so. Start the board with `~/.local/bin/ckanban start` and keep that terminal open; tell the user this, since nothing restarts it after a reboot.

If `curl` can't reach ckanban.dev or raw.githubusercontent.com but Node is installed, `npx --yes ckanban` does the same steps.

Options (environment variables, put before `bash`): `CKANBAN_VERSION=0.1.0` pins a version; `CKANBAN_BIN_DIR=/path` changes the install folder; `CKANBAN_NO_DAEMON=1` installs the program without starting the background service (start it later with `ckanban install`); `CKANBAN_NO_MENUBAR=1` skips the menu bar app.

## 3. Make `ckanban` available on PATH

```bash
command -v ckanban || echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc   # Linux: ~/.bashrc
```

If you appended to `~/.zshrc` (or `~/.bashrc`), tell the user to open a new terminal (or `source` that file). In your own shell use the full path `~/.local/bin/ckanban` until then.

## 4. Verify

```bash
~/.local/bin/ckanban --version
curl -s http://localhost:7777/api/health
curl -s http://localhost:7777/api/providers   # each AI with "installed" and "signedIn"
launchctl print gui/$(id -u)/io.ckanban.daemon | grep -E "state|pid"   # Mac
systemctl --user status ckanban --no-pager | head -3                    # Linux
```

Expected: a version number, JSON like `{"claude":true,"git":true,"gh":true,"pty":true}`, and `state = running` (Mac) or `active (running)` (Linux). On Linux, if the user wants the board to keep running after they log out, suggest `loginctl enable-linger`. In that JSON nothing has to be true for the board to work: `"claude"` only says whether Claude Code was found (`false` is fine for a user with another AI), `git` and `gh` are optional, and `"pty":false` only means the built-in terminal is off. What counts is `/api/providers`: at least one of `claude`, `codex`, `gemini` and `grok` must have `"installed":true`, and `"signedIn"` not `false` (`null` means the board can't tell yet).

- The AI the user has shows `"installed":false` → the service cannot find its program (`claude`, `codex`, `agy` or `grok`) on its PATH. Make sure the program works in the user's shell, then re-run `~/.local/bin/ckanban install` from that shell (it records the current PATH). `"signedIn":false` → the user signs in to that AI themselves.
- `curl` fails to connect → check `~/.claude-kanban/daemon.log`. If port 7777 is in use by something else (`ckanban fix` says so), tell the user. To use another port, set `"port": 7790` (for example) in `~/.claude-kanban/config.json`, run `ckanban restart`, and open that port instead.

## 5. Hand over to the user

Tell them:
- Open http://localhost:7777.
- Board switcher (top left) → **New board…** → pick a project folder (or Browse…). One board per folder.
- The first board asks them to make their first teammate: a face, a name and the AI it runs on.
- **New ticket** → describe the task and pick who starts. The teammate asks questions first and proposes a clear ticket, or does the work right away. **Save for later** parks it in Backlog.
- Teammates, whichever AI they run on, can run any command on that computer without asking, starting in that folder. Only create boards for folders, and give them work, that they trust an AI with.

## Updating, restarting, uninstalling

```bash
ckanban update      # get the latest release; the service restarts once nothing is running
ckanban restart     # restart the service once nothing is running (--now: at once)
ckanban stop        # Linux: stop the board (the service, or one started with ckanban start)
ckanban uninstall   # stop and remove the service, phone access and the Claude Code/Codex link; boards in ~/.claude-kanban are kept
```

To remove everything: `ckanban uninstall && rm ~/.local/bin/ckanban` (uninstall also turns off phone access and removes ckanban from Claude Code and Codex) (and `rm -rf ~/.claude-kanban` only if the user explicitly wants their boards deleted — it cannot be undone).

## Do not

- Do not run `sudo` for any ckanban step; everything installs in the user's home folder.
- Do not delete `~/.claude-kanban` unless the user explicitly asks.
- Do not enter passwords or tokens on the user's behalf (e.g. `gh auth login`); ask the user to run interactive logins themselves.
