# ckanban

Kanban board for Claude Code. Move a ticket to Ready and Claude works on it by itself, in any folder, with or without git.

```bash
npx ckanban
```

This downloads the ckanban app, checks it against the release's checksums, puts it in `~/.local/bin/ckanban`, starts it as a background service and opens the board at http://localhost:7777. Needs one of these, signed in: [Claude Code](https://claude.com/claude-code), Codex, Gemini or Grok. Works on macOS and Linux (x64 and arm64); on Linux the background service is a systemd user service, and without systemd you start the board with `ckanban start`.

After that, `npx ckanban` opens the board, and `npx ckanban <command>` runs any ckanban command (for example `npx ckanban update`).

Settings: `CKANBAN_VERSION=0.14.0` picks a version, `CKANBAN_BIN_DIR` picks the folder, `CKANBAN_NO_DAEMON=1` skips the background service.

Everything else: https://github.com/leoawesome/ckanban
