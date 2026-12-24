import { expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function install(mode: string, os = "Darwin", port = "7790", menu = "", more: { root?: boolean; ssh?: boolean; noService?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "website-install-"));
  const board = "http://localhost:" + port;
  function stub(name: string, body: string) {
    writeFileSync(join(home, name), "#!/bin/bash\n" + body, { mode: 0o755 });
  }
  try {
    stub("uname", 'if [ "$1" = -s ]; then echo "$OS"; else echo arm64; fi');
    stub("sleep", "exit 0");
    stub("id", more.root ? "echo 0" : "echo 501");
    // The real xattr removing com.apple.quarantine sets off the Mac's security alerts, so it is never run here. Its
    // calls go to a file of their own: the tests compare `events` exactly.
    stub("xattr", 'echo "$*" >> "$HOME/xattr-calls"');
    writeFileSync(join(home, "xattr-calls"), "");
    stub("asset", 'if [ "$1" = install ]; then [ -n "$NO_SERVICE" ] && echo "No service." || echo "Board: $EXPECTED"; else echo test; fi');
    const hash = new Bun.CryptoHasher("sha256").update(readFileSync(join(home, "asset"))).digest("hex");
    const app = join(home, "Applications", "ckanban status.app");
    let sums = hash + "  ckanban-" + os.toLowerCase() + "-arm64\n";
    if (menu) {
      stub("pkill", 'echo quit >> "$HOME/events"');
      const bundle = (path: string) => {
        mkdirSync(join(path, "Contents/MacOS"), { recursive: true });
        writeFileSync(join(path, "Contents/Info.plist"), readFileSync("macos/menubar/Info.plist"));
        writeFileSync(join(path, "Contents/MacOS/ckanban-status"), "#!/bin/sh\nexit 0", { mode: 0o755 });
      };
      const fresh = join(home, "ckanban status.app");
      bundle(fresh);
      const zip = join(home, "ckanban-status.zip");
      expect(Bun.spawnSync(["ditto", "-c", "-k", "--keepParent", fresh, zip]).exitCode).toBe(0);
      sums += new Bun.CryptoHasher("sha256").update(readFileSync(zip)).digest("hex") + "  ckanban-status.zip\n";
      mkdirSync(join(home, "Applications"));
      if (menu === "link") symlinkSync(fresh, app);
      else if (menu === "nested") {
        mkdirSync(app);
        symlinkSync(join(fresh, "Contents"), join(app, "Contents"));
      }
      else if (menu === "folder") mkdirSync(app);
      else if (menu !== "fresh") bundle(app);
      if (menu !== "fresh") writeFileSync(join(app, "keep"), "mine");
    }
    writeFileSync(join(home, "SHA256SUMS"), sums);
    stub("curl", `
for url in "$@"; do :; done
case "$url" in
  file://*) exec /usr/bin/curl "$@" ;;
  "$EXPECTED/api/health")
    [ "$MODE" != down ] || exit 7
    if [ ! -f "$HOME/tried" ]; then touch "$HOME/tried"; exit 7; fi
    echo '{"claude":false,"git":true,"gh":false,"pty":true}' ;;
  "$EXPECTED/") [ "$MODE" != broken ] || exit 22; echo '<!doctype html>' ;;
  *) exit 1 ;;
esac
echo "$url" >> "$HOME/events"`);
    for (const command of ["open", "xdg-open"]) stub(command, 'echo "open $1" >> "$HOME/events"');
    writeFileSync(join(home, "events"), "");
    const result = Bun.spawnSync(["bash", "install.sh"], {
      env: { HOME: home, PATH: home + ":/usr/bin:/bin", OS: os, MODE: mode, EXPECTED: board,
        NO_SERVICE: more.noService ? "1" : "", ...(more.ssh ? { SSH_CONNECTION: "10.0.0.1 5 10.0.0.2 22" } : {}),
        CKANBAN_NO_MENUBAR: !menu || menu === "skip" ? "1" : "", CKANBAN_DOWNLOAD_URL: "file://" + join(home, "asset") },
    });
    return { kept: existsSync(join(app, "keep")), linked: lstatSync(app, { throwIfNoEntry: false })?.isSymbolicLink(),
      opened: result.exitCode === 0 && readFileSync(join(home, "events"), "utf8").includes("open " + app),
      code: result.exitCode, output: result.stdout.toString() + result.stderr.toString(),
      events: readFileSync(join(home, "events"), "utf8").trim().split("\n"),
      xattr: readFileSync(join(home, "xattr-calls"), "utf8").split("\n").filter(Boolean) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Checks which files the installer asked to take com.apple.quarantine off: the download, then the menu bar app. */
function expectUnquarantined(calls: string[], menuApp = false) {
  expect(calls).toEqual([
    expect.stringMatching(/^-d com\.apple\.quarantine \/\S*\/ckanban\.\w+$/),
    ...(menuApp ? [expect.stringMatching(/^-dr com\.apple\.quarantine \/\S*\/ckanban status\.app$/)] : []),
  ]);
}

for (const port of ["7777", "7790"]) {
  test("Mac waits for health and the board page on port " + port, () => {
    const url = "http://localhost:" + port;
    const result = install("slow", "Darwin", port);
    expect(result.code).toBe(0);
    expect(result.events).toEqual([url + "/api/health", url + "/", "open " + url]);
    expect(result.output).toContain("Done. Board: " + url);
    expectUnquarantined(result.xattr);
  });
}

for (const mode of ["down", "broken"]) {
  test("Mac reports startup trouble without opening a browser: " + mode, () => {
    const result = install(mode);
    expect(result.events.join(" ")).not.toContain("open ");
    expect(result.code).toBe(1);
    expect(result.output).toContain("daemon.log");
    expect(result.output).not.toContain("Done. Board:");
    expectUnquarantined(result.xattr);
  });
}

test("Linux still opens the configured address", () => {
  const result = install("slow", "Linux");
  expect(result.events.at(-1)).toBe("open http://localhost:7790");
  expect(result.xattr).toEqual([]);
});

test("Linux as root: says that Claude refuses, with the two commands, before installing, and goes on", () => {
  const { code, output } = install("slow", "Linux", "7790", "", { root: true });
  expect(code).toBe(0);
  expect(output).toContain("Done. Board: ");
  const commands = "    useradd -m -s /bin/bash ckanban\n    su - ckanban -c 'curl -fsSL https://ckanban.dev/install | bash'\n";
  expect(output.slice(0, output.indexOf("Installing ckanban"))).toContain(commands);
  expect(output).toContain("You are root. Claude refuses to work as root. Make a normal user and install there:");
  for (const quiet of [install("slow", "Linux"), install("slow", "Darwin", "7790", "", { root: true })]) expect(quiet.output).not.toContain("root");
});

test("over ssh: one line after the address, with the board's own port", () => {
  const line = "From your own computer: ssh -L 7790:localhost:7790 you@server, then open http://localhost:7790";
  expect(install("slow", "Linux", "7790", "", { ssh: true }).output).toMatch(new RegExp("Done\\. Board: http://localhost:7790\\S*\\n" + line + "\\n"));
  expect(install("slow", "Linux").output).not.toContain("ssh");
});

test("Linux without a service and without an AI: both closing lines say ckanban start", () => {
  const without = install("slow", "Linux", "7790", "", { noService: true }).output;
  expect(without).toMatch(/Done\. Start the board with: \S*ckanban start /);
  expect(without).toMatch(/Install one of the AIs above and sign in, then run: \S*ckanban start/);
  expect(without).not.toContain("ckanban restart");
  expect(install("slow", "Linux").output).toMatch(/then run: \S*ckanban restart/);
});

for (const menu of ["folder", "link", "nested", "skip", "fresh", "upgrade"]) {
  test.skipIf(process.platform !== "darwin")("Mac menu app: " + menu, () => {
    const result = install("slow", "Darwin", "7790", menu);
    const installed = menu === "upgrade" || menu === "fresh";
    expect(result.code).toBe(0);
    expect(result.kept).toBe(!installed);
    expect(result.linked).toBe(menu === "link");
    expect(result.opened).toBe(installed);
    if (!installed) expect(result.events).not.toContain("quit");
    // Every case but "skip" unpacks the app and clears it before looking at what is already in Applications.
    expectUnquarantined(result.xattr, menu !== "skip");
    expect(result.events.at(-1)).toBe("open http://localhost:7790");
  });
}
