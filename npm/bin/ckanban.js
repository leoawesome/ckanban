#!/usr/bin/env node
// `npx ckanban`: installs the ckanban app (Mac or Linux) the first time, then passes any command on to it.
// Env: CKANBAN_VERSION=0.14.0 (default: this package's version)  CKANBAN_BIN_DIR=~/.local/bin
//      CKANBAN_NO_DAEMON=1 (don't start the background service)  CKANBAN_NO_MENUBAR=1 (skip the menu bar app)
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assetName, binDir, installBinary, installMenuApp, isInstalled, isMenuApp, noBuildMessage } from "../lib/install.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const dir = binDir();
const app = join(dir, "ckanban");

function run(cmdArgs) {
  const r = spawnSync(app, cmdArgs, { stdio: "inherit" });
  return r.status ?? 1;
}

function check(cmd, hint) {
  return spawnSync("sh", ["-c", cmd], { stdio: "ignore" }).status === 0 || (console.warn(`! ${hint}`), false);
}

async function setup() {
  // Claude Code refuses to run as root. Another AI may work, so this only says so.
  if (!mac && process.getuid?.() === 0) {
    console.warn("! You are root. Claude refuses to work as root. Make a normal user and install there:\n" +
      "    useradd -m -s /bin/bash ckanban\n    su - ckanban -c 'curl -fsSL https://ckanban.dev/install | bash'");
  }
  await installBinary({ version: process.env.CKANBAN_VERSION || pkg.version, dir });
  // One AI is enough. Gemini's command is `agy`.
  check("command -v claude || command -v codex || command -v agy || command -v grok",
    "No AI found. Install one of these and sign in: Claude Code (https://claude.com/claude-code), Codex (https://developers.openai.com/codex/cli), Gemini (https://antigravity.google) or Grok (https://x.ai/cli)");
  if (mac) {
    // A new Mac has a /usr/bin/git placeholder that only works once Apple's developer tools are installed.
    check('command -v git && { [ "$(command -v git)" != /usr/bin/git ] || xcode-select -p; }',
      "git not found (optional): tickets will edit your folder directly. To get version history, run: xcode-select --install");
  } else {
    check("command -v git", "git not found (optional): tickets will edit your folder directly. To get version history, install git (for example: sudo apt install git)");
    check("command -v ps", "ps not found: install it (for example: sudo apt install procps) so the board can watch its runs");
  }
  const version = process.env.CKANBAN_VERSION || pkg.version;
  // The menu bar app is a Mac app.
  const menuApp = !mac || process.env.CKANBAN_NO_MENUBAR ? null : await installMenuApp({ version });
  if (process.env.CKANBAN_NO_DAEMON) {
    warnPath();
    console.log("\nDone. Start the board with: ckanban install");
    return;
  }
  await startBoard(menuApp);
}

/** Sets up the background service, waits until the board answers, then opens it and says "Done". */
async function startBoard(menuApp = null) {
  // `ckanban install` prints "Board: <address>" when the service started (another port in config.json counts).
  const r = spawnSync(app, ["install"], { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
  process.stdout.write(r.stdout ?? "");
  if (r.status !== 0) process.exit(1);
  const url = /^Board: (\S+)$/m.exec(r.stdout ?? "")?.[1];
  const board = url ?? "http://localhost:7777";
  // Linux without systemd starts no service, so there is no address and nothing to wait for.
  const started = (mac || !!url) && (await boardUp(board));
  if (!started && mac) {
    throw new Error(`Installed ckanban, but the board did not respond at ${board}. Check ${join(process.env.CKANBAN_HOME || join(homedir(), ".claude-kanban"), "daemon.log")} and try ${app} fix.`);
  }
  if (started) {
    // Its first start turns "Open at login" on; the user can untick it in its menu.
    if (menuApp && isMenuApp(menuApp)) spawnSync("open", [menuApp], { stdio: "ignore" });
    run(["open"]);
  }
  warnPath();
  const port = board.split(":").pop();
  const ssh = process.env.SSH_CONNECTION ? `\nFrom your own computer: ssh -L ${port}:localhost:${port} you@server, then open ${board}` : "";
  console.log(!started ? `\nDone. Start the board with: ckanban start (keep that terminal open), then open ${board}`
    : `\nDone. Board: ${board}${ssh}\nUpdate later with: ckanban update`);
}

function warnPath() {
  if (!(process.env.PATH ?? "").split(":").includes(dir)) {
    console.warn(`! ${dir} is not on your PATH. Add this to ${mac ? "~/.zshrc" : "~/.bashrc"}:  export PATH="${dir}:$PATH"`);
  }
}

/** Plain `npx ckanban` with the program there: opens the board, or first sets up a service that was uninstalled. */
async function openBoard() {
  const r = spawnSync(app, ["open"], { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
  if (r.status !== 0 && !process.env.CKANBAN_NO_DAEMON && (r.stdout ?? "").includes("Run: ckanban install")) {
    await startBoard();
    return 0;
  }
  process.stdout.write(r.stdout ?? "");
  return r.status ?? 1;
}

const mac = process.platform === "darwin";

/** Whether ckanban itself (not another program on its port) answers at `board`: 20 tries a second apart, as install.sh. */
async function boardUp(board) {
  // The board listens on 127.0.0.1 only; "localhost" can mean ::1 to an older Node.
  const health = `${board.replace("//localhost:", "//127.0.0.1:")}/api/health`;
  for (let i = 0; i < 20; i++) {
    try {
      const r = await fetch(health, { signal: AbortSignal.timeout(2000) });
      if (r.ok && (await r.text()).includes('"claude":')) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

if (!assetName()) {
  console.error(noBuildMessage());
  process.exit(1);
}

try {
  if (!isInstalled(dir)) {
    await setup();
    if (args.length === 0) process.exit(0);
  }
  // Already installed: plain `npx ckanban` opens the board, anything else goes to the app.
  process.exit(args.length ? run(args) : await openBoard());
} catch (e) {
  console.error(`✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
