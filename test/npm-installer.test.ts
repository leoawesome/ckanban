import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetName, assetUrl, expectedSum, installBinary, installMenuApp, menuAppPath, sha256 } from "../npm/lib/install.js";

test("npm installer picks the release asset for each Mac and Linux chip, nothing elsewhere", () => {
  expect(assetName("darwin", "arm64")).toBe("ckanban-darwin-arm64");
  expect(assetName("darwin", "x64", () => false)).toBe("ckanban-darwin-x64");
  expect(assetName("darwin", "x64", () => true)).toBe("ckanban-darwin-arm64");
  expect(assetName("linux", "x64")).toBe("ckanban-linux-x64");
  expect(assetName("linux", "arm64")).toBe("ckanban-linux-arm64");
  expect(assetName("linux", "ia32")).toBeNull();
  expect(assetName("win32", "x64")).toBeNull();
});

test("npm installer builds latest and pinned download URLs", () => {
  expect(assetUrl("ckanban-darwin-arm64")).toBe("https://github.com/leoawesome/ckanban/releases/latest/download/ckanban-darwin-arm64");
  expect(assetUrl("ckanban-darwin-x64", "0.14.0")).toBe("https://github.com/leoawesome/ckanban/releases/download/v0.14.0/ckanban-darwin-x64");
  expect(assetUrl("ckanban-darwin-x64", "v0.14.0")).toBe("https://github.com/leoawesome/ckanban/releases/download/v0.14.0/ckanban-darwin-x64");
});

test("npm installer reads the expected checksum from SHA256SUMS", () => {
  const sums = "AAA111  ckanban-darwin-arm64\nbbb222 *ckanban-darwin-x64\n";
  expect(expectedSum(sums, "ckanban-darwin-arm64")).toBe("aaa111");
  expect(expectedSum(sums, "ckanban-darwin-x64")).toBe("bbb222");
  expect(expectedSum(sums, "ckanban-darwin")).toBeNull();
  expect(sha256(Buffer.from("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("npm installer puts nothing in place when the checksum doesn't match", async () => {
  if (!assetName()) return;
  const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ckanban-npm-test-"));
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) =>
    new Response(String(url).endsWith("SHA256SUMS") ? `${"0".repeat(64)}  ${assetName()}\n` : "tampered")) as unknown as typeof fetch;
  try {
    await expect(installBinary({ version: "0.14.0", dir, log: () => {} })).rejects.toThrow("Checksum mismatch");
    expect(existsSync(join(dir, "ckanban"))).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("npm installer skips the menu bar app quietly when a release has none, and refuses a bad checksum", async () => {
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  const quiet = { log: () => {}, warn: () => {} };
  try {
    // An older release: SHA256SUMS lists only the binaries, so the zip isn't even downloaded.
    globalThis.fetch = (async (url: string) => {
      fetched.push(String(url));
      return new Response(`${"0".repeat(64)}  ckanban-darwin-arm64\n`);
    }) as unknown as typeof fetch;
    expect(await installMenuApp({ version: "0.14.0", ...quiet })).toBeNull();
    expect(fetched.every((u) => u.endsWith("SHA256SUMS"))).toBe(true);
    // Listed, but the download doesn't match: nothing put in place.
    const warned: string[] = [];
    globalThis.fetch = (async (url: string) =>
      new Response(String(url).endsWith("SHA256SUMS") ? `${"0".repeat(64)}  ckanban-status.zip\n` : "tampered")) as unknown as typeof fetch;
    expect(await installMenuApp({ version: "0.14.0", log: () => {}, warn: (m: string) => warned.push(m) })).toBeNull();
    expect(warned.join()).toContain("Checksum mismatch");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Run the npm entry point with local downloads and a fake board. Never stop or open a real app.
for (const scenario of ["folder", "wrong id", "wrong executable", "linked parent", "linked app", "linked plist",
  "broken link", "invalid download", "skip", "changed before open", "fresh", "upgrade"]) {
  test.skipIf(process.platform !== "darwin")(`npm menu app: ${scenario}`, () => {
    const home = mkdtempSync(join(tmpdir(), "npm-menu-"));
    const target = menuAppPath(home);
    const source = join(home, "ckanban status.app");
    const plist = readFileSync("macos/menubar/Info.plist", "utf8");
    function bundle(path: string, info: string) {
      mkdirSync(join(path, "Contents/MacOS"), { recursive: true });
      writeFileSync(join(path, "Contents/Info.plist"), info);
      writeFileSync(join(path, "Contents/MacOS/ckanban-status"), "#!/bin/sh\n", { mode: 0o755 });
    }
    try {
      bundle(source, scenario === "invalid download" ? plist.replace("io.ckanban.status", "other") : plist);
      execFileSync("ditto", ["-c", "-k", "--keepParent", source, join(home, "menu.zip")]);
      const sentinel = join(target, "keep");
      if (scenario !== "fresh") {
        mkdirSync(target, { recursive: true });
        if (scenario !== "folder") bundle(target, scenario === "wrong id" ? plist.replace("io.ckanban.status", "other")
          : scenario === "wrong executable" ? plist.replace("ckanban-status", "other") : plist);
        writeFileSync(sentinel, "mine");
      }
      const link = scenario === "linked parent" ? join(home, "Applications")
        : scenario === "linked plist" ? join(target, "Contents/Info.plist")
        : scenario === "linked app" || scenario === "broken link" ? target : null;
      if (link) {
        renameSync(link, join(home, "original"));
        symlinkSync(join(home, scenario === "broken link" ? "missing" : "original"), link);
      }
      for (const cmd of ["pkill", "open", "xattr"]) {
        writeFileSync(join(home, cmd), `#!/bin/sh\necho ${cmd} "$@" >> "$HOME/actions"\n`, { mode: 0o755 });
      }
      writeFileSync(join(home, "board"), `#!/bin/sh
echo "board $1" >> "$HOME/actions"
[ "$1" = install ] && echo "Board: http://localhost:7791"
if [ "$1" = install ] && [ "$CHANGE" = yes ]; then
  rm "$HOME/Applications/ckanban status.app/Contents/Info.plist"
fi
exit 0
`);
      execFileSync("node", ["--input-type=module", "-e", `
        import { readFileSync } from "node:fs";
        import { assetName, menuAppPath, sha256, MENU_ZIP } from "./npm/lib/install.js";
        if (menuAppPath() !== process.env.TARGET) throw Error("unexpected home");
        const file = name => readFileSync(process.env.HOME + "/" + name);
        const assets = { [assetName()]: file("board"), [MENU_ZIP]: file("menu.zip") };
        assets.SHA256SUMS = Object.entries(assets).map(([key, data]) => sha256(data) + "  " + key).join("\\n");
        assets.health = '{"claude":true,"git":true,"gh":false,"pty":true}';
        globalThis.fetch = async url => new Response(assets[url.split("/").pop()]);
        globalThis.setTimeout = callback => callback(); // No real service to wait for.
        await import("./npm/bin/ckanban.js");
      `], { env: { HOME: home, PATH: home + ":" + process.env.PATH, TARGET: target,
        CKANBAN_NO_MENUBAR: scenario === "skip" ? "1" : "", CHANGE: scenario === "changed before open" ? "yes" : "no" },
        stdio: "pipe" });
      const actions = readFileSync(join(home, "actions"), "utf8");
      expect(actions).toContain("board open");
      if (link) expect(lstatSync(link).isSymbolicLink()).toBe(true);
      const launch = scenario === "fresh" || scenario === "upgrade";
      if (launch) {
        expect(existsSync(sentinel)).toBe(false);
        expect(readFileSync(join(target, "Contents/Info.plist"), "utf8")).toBe(plist);
      } else if (scenario !== "changed before open" && scenario !== "broken link") {
        expect(readFileSync(sentinel, "utf8")).toBe("mine");
      }
      expect(actions.includes("open " + target)).toBe(launch);
      expect(actions.includes("pkill")).toBe(scenario === "upgrade" || scenario === "changed before open");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

/** What `npx ckanban` prints on a pretend Linux computer; the board answers on port 7791 when there is a service. */
function onLinux(more: { root?: boolean; ssh?: boolean; noService?: boolean }) {
  const home = mkdtempSync(join(tmpdir(), "npm-linux-"));
  try {
    writeFileSync(join(home, "board"), `#!/bin/sh\n[ "$1" = install ] && ${more.noService ? "echo No service." : "echo Board: http://localhost:7791"}\nexit 0\n`);
    const { SSH_CONNECTION: _, ...env } = process.env;
    const r = Bun.spawnSync(["node", "--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      Object.defineProperty(process, "platform", { value: "linux" });
      Object.defineProperty(process, "arch", { value: "x64" });
      process.getuid = () => ${more.root ? 0 : 501};
      const { sha256 } = await import("./npm/lib/install.js");
      const app = readFileSync(process.env.HOME + "/board");
      globalThis.fetch = async (url) => new Response(url.endsWith("SHA256SUMS") ? sha256(app) + "  ckanban-linux-x64" : url.endsWith("/api/health") ? '{"claude":true}' : app);
      await import("./npm/bin/ckanban.js");
    `], { env: { ...env, HOME: home, CKANBAN_BIN_DIR: join(home, "bin"), CKANBAN_NO_DAEMON: "", ...(more.ssh ? { SSH_CONNECTION: "10.0.0.1 5 10.0.0.2 22" } : {}) } });
    expect(r.exitCode).toBe(0);
    return { out: r.stdout.toString(), err: r.stderr.toString() };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("npx ckanban on Linux: says root and ssh only when they are so", () => {
  const root = onLinux({ root: true });
  expect(root.err).toContain("! You are root. Claude refuses to work as root. Make a normal user and install there:\n    useradd -m -s /bin/bash ckanban\n    su - ckanban -c 'curl -fsSL https://ckanban.dev/install | bash'\n");
  expect(root.out).toContain("Done. Board: http://localhost:7791\nUpdate later");
  const ssh = onLinux({ ssh: true });
  expect(ssh.err).not.toContain("root");
  expect(ssh.out).toContain("Done. Board: http://localhost:7791\nFrom your own computer: ssh -L 7791:localhost:7791 you@server, then open http://localhost:7791\nUpdate later");
  expect(onLinux({ ssh: true, noService: true }).out).toContain("Done. Start the board with: ckanban start");
});

/**
 * `npx ckanban` on a pretend Mac whose board uses port 18790. `health`: what answers there (null: nothing).
 * `installed`: the program is there already; `service`: the background service is set up (else `open` says so).
 */
function onMac(more: { health: string | null; installed?: boolean; service?: boolean; noDaemon?: boolean; args?: string[] }) {
  const home = mkdtempSync(join(tmpdir(), "npm-mac-"));
  try {
    writeFileSync(join(home, "board"), `#!/bin/sh
[ "$1" = --version ] || echo "board $*" >> "$HOME/actions"
case "$1" in
  install) touch "$HOME/service"; echo "Board: http://localhost:18790";;
  open) [ -f "$HOME/service" ] || { echo "The board isn't set up to run in the background. Run: ckanban install"; exit 1; };;
esac
exit 0
`, { mode: 0o755 });
    if (more.service) writeFileSync(join(home, "service"), "");
    if (more.installed) {
      mkdirSync(join(home, "bin"));
      writeFileSync(join(home, "bin/ckanban"), readFileSync(join(home, "board")), { mode: 0o755 });
    }
    const { SSH_CONNECTION: _, ...env } = process.env;
    const r = Bun.spawnSync(["node", "--input-type=module", "-e", `
      import { appendFileSync, readFileSync } from "node:fs";
      Object.defineProperty(process, "platform", { value: "darwin" });
      process.argv = [process.argv[0], "ckanban", ...JSON.parse(process.env.NPX_ARGS)];
      const { assetName, sha256 } = await import("./npm/lib/install.js");
      const app = readFileSync(process.env.HOME + "/board");
      const health = JSON.parse(process.env.HEALTH);
      globalThis.setTimeout = (callback) => void queueMicrotask(callback); // No real waits.
      globalThis.fetch = async (url) => {
        if (url.endsWith("/api/health")) {
          appendFileSync(process.env.HOME + "/actions", "asked " + url + "\\n");
          if (health === null) throw new Error("refused");
          return new Response(health);
        }
        return new Response(url.endsWith("SHA256SUMS") ? sha256(app) + "  " + assetName() : app);
      };
      await import("./npm/bin/ckanban.js");
    `], { env: { ...env, HOME: home, CKANBAN_HOME: "", CKANBAN_VERSION: "", CKANBAN_BIN_DIR: join(home, "bin"), CKANBAN_NO_DAEMON: more.noDaemon ? "1" : "", CKANBAN_NO_MENUBAR: "1",
      HEALTH: JSON.stringify(more.health), NPX_ARGS: JSON.stringify(more.args ?? []) } });
    const actions = existsSync(join(home, "actions")) ? readFileSync(join(home, "actions"), "utf8").trim().split("\n") : [];
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), home,
      board: actions.filter((a) => a.startsWith("board ")), asked: [...new Set(actions.filter((a) => a.startsWith("asked ")))] };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
const HEALTHY = '{"claude":false,"git":true,"gh":false,"pty":true}';

test("npx ckanban on a Mac: Done with the board's own port once the board answers there", () => {
  const r = onMac({ health: HEALTHY });
  expect(r.code).toBe(0);
  expect(r.board).toEqual(["board install", "board open"]);
  expect(r.asked).toEqual(["asked http://127.0.0.1:18790/api/health"]);
  expect(r.out).toContain("Done. Board: http://localhost:18790\n");
});

test("npx ckanban on a Mac: no board, or another program on its port: says so, no browser, no Done", () => {
  for (const health of [null, "<h1>My shop</h1>", '{"ok":true}']) {
    const r = onMac({ health });
    expect(r.code).toBe(1);
    expect(r.board).toEqual(["board install"]);
    expect(r.out).not.toContain("Done.");
    expect(r.err).toContain(`Installed ckanban, but the board did not respond at http://localhost:18790. Check ${r.home}/.claude-kanban/daemon.log and try ${r.home}/bin/ckanban fix.`);
  }
});

test("npx ckanban after ckanban uninstall sets the service up again; with a service it only opens", () => {
  const again = onMac({ health: HEALTHY, installed: true });
  expect(again.code).toBe(0);
  expect(again.board).toEqual(["board open", "board install", "board open"]);
  expect(again.out).not.toContain("Run: ckanban install");
  expect(again.out).toContain("Done. Board: http://localhost:18790\n");

  const there = onMac({ health: HEALTHY, installed: true, service: true });
  expect({ code: there.code, board: there.board, out: there.out }).toEqual({ code: 0, board: ["board open"], out: "" });

  // Told not to start the service: only what `open` says. A command typed out is passed on as it is.
  for (const more of [{ noDaemon: true }, { args: ["open"] }]) {
    const r = onMac({ health: HEALTHY, installed: true, ...more });
    expect({ code: r.code, board: r.board }).toEqual({ code: 1, board: ["board open"] });
    expect(r.out).toContain("Run: ckanban install");
  }
});
