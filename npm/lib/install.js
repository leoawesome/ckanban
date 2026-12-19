// Downloads the ckanban app (Mac or Linux) from GitHub releases, checks it against SHA256SUMS
// and puts it in place. Same steps as install.sh, in plain Node (no Bun needed).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const REPO = "leoawesome/ckanban";

/** Whether this process is an Intel program running under Rosetta on Apple Silicon. */
function underRosetta() {
  return spawnSync("sysctl", ["-n", "sysctl.proc_translated"], { encoding: "utf8" }).stdout?.trim() === "1";
}

/**
 * Release asset name for this system and chip, or null when ckanban has no build for it. An Intel Node running under
 * Rosetta on Apple Silicon still gets the native build.
 */
export function assetName(platform = process.platform, arch = process.arch, rosetta = underRosetta) {
  if (platform === "linux") return arch === "arm64" ? "ckanban-linux-arm64" : arch === "x64" ? "ckanban-linux-x64" : null;
  if (platform !== "darwin") return null;
  if (arch === "arm64") return "ckanban-darwin-arm64";
  if (arch === "x64") return rosetta() ? "ckanban-darwin-arm64" : "ckanban-darwin-x64";
  return null;
}

/** Why there is no build here, in plain words. */
export function noBuildMessage(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") return `ckanban has no build for this Mac's chip (${arch}).`;
  if (platform === "linux") return `ckanban has no build for this computer's chip (${arch}).`;
  return "ckanban supports macOS and Linux only.";
}

/** Download URL of an asset; version "latest" or e.g. "0.14.0" / "v0.14.0". */
export function assetUrl(asset, version = "latest", repo = REPO) {
  if (version === "latest") return `https://github.com/${repo}/releases/latest/download/${asset}`;
  return `https://github.com/${repo}/releases/download/v${String(version).replace(/^v/, "")}/${asset}`;
}

/** The expected sha256 for `asset` from a SHA256SUMS file (`<hash>  <name>` or `<hash> *<name>`), or null. */
export function expectedSum(sums, asset) {
  for (const line of sums.split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (hash && (name === asset || name === `*${asset}`)) return hash.toLowerCase();
  }
  return null;
}

export function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function binDir(env = process.env) {
  return env.CKANBAN_BIN_DIR || join(homedir(), ".local", "bin");
}

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Downloads, verifies and installs the binary to `<binDir>/ckanban`. Nothing is put in place
 * unless the checksum matches. Returns the installed path and the version it reports.
 */
export async function installBinary({ version = "latest", dir = binDir(), log = console.log } = {}) {
  const asset = assetName();
  if (!asset) throw new Error(noBuildMessage());
  const url = assetUrl(asset, version);
  log(`Installing ckanban (${version}, ${asset.replace("ckanban-", "")})`);
  const [bin, sums] = await Promise.all([
    download(url),
    download(url.replace(/[^/]+$/, "SHA256SUMS")).then(
      (b) => b.toString("utf8"),
      () => {
        throw new Error("Couldn't download the checksums, so the app can't be verified. Nothing was installed.");
      },
    ),
  ]);
  const want = expectedSum(sums, asset);
  if (!want) throw new Error(`SHA256SUMS has no entry for ${asset}. Nothing was installed.`);
  const got = sha256(bin);
  if (got !== want) throw new Error(`Checksum mismatch for ${asset}: expected ${want}, got ${got}. The download may be corrupt or tampered with. Nothing was installed.`);
  log("✓ Checksum verified");

  mkdirSync(dir, { recursive: true });
  const tmp = join(tmpdir(), `ckanban-${process.pid}-${Date.now()}`);
  const target = join(dir, "ckanban");
  try {
    writeFileSync(tmp, bin, { mode: 0o755 });
    chmodSync(tmp, 0o755);
    if (process.platform === "darwin") spawnSync("xattr", ["-d", "com.apple.quarantine", tmp], { stdio: "ignore" });
    try {
      renameSync(tmp, target);
    } catch {
      // Temp folder on another disk: copy instead.
      copyFileSync(tmp, target);
      chmodSync(target, 0o755);
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  const v = spawnSync(target, ["--version"], { encoding: "utf8" });
  if (v.status !== 0) throw new Error(`Installed ${target}, but it doesn't start: ${(v.stderr || "").trim()}`);
  const installed = v.stdout.trim();
  log(`✓ Installed ${target} (${installed})`);
  return { path: target, version: installed };
}

export function isInstalled(dir = binDir()) {
  return existsSync(join(dir, "ckanban"));
}

export const MENU_ZIP = "ckanban-status.zip";
export function menuAppPath(home = homedir()) {
  return join(home, "Applications", "ckanban status.app");
}

// Match install.sh and uninstall. Check each directory before looking through it.
export function isMenuApp(app) {
  const contents = join(app, "Contents");
  const macOS = join(contents, "MacOS");
  const info = join(contents, "Info.plist");
  const executable = join(macOS, "ckanban-status");
  try {
    for (const dir of [dirname(app), app, contents, macOS]) {
      if (!lstatSync(dir).isDirectory()) return false;
    }
    if (!lstatSync(info).isFile() || !lstatSync(executable).isFile()) return false;
    accessSync(executable, constants.X_OK);
    const matches = (key, value) => {
      const result = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, info], { encoding: "utf8" });
      return result.status === 0 && result.stdout === value + "\n";
    };
    return matches("CFBundleIdentifier", "io.ckanban.status") && matches("CFBundleExecutable", "ckanban-status");
  } catch {
    return false;
  }
}

/**
 * The menu bar app (what every board is doing, from the Mac's menu bar) to ~/Applications, checked against the
 * release's SHA256SUMS. Never fails the install: an older release without it, a failed download or a bad checksum
 * only skips it. Returns the app's path, or null when it wasn't installed.
 */
export async function installMenuApp({ version = "latest", log = console.log, warn = console.warn } = {}) {
  try {
    const url = assetUrl(MENU_ZIP, version);
    const sums = (await download(url.replace(/[^/]+$/, "SHA256SUMS"))).toString("utf8");
    const want = expectedSum(sums, MENU_ZIP);
    if (!want) return null;
    const zip = await download(url);
    if (sha256(zip) !== want) {
      warn("! Checksum mismatch for the menu bar app: not installed.");
      return null;
    }
    const dir = mkdtempSync(join(tmpdir(), "ckanban-status-"));
    try {
      writeFileSync(join(dir, MENU_ZIP), zip);
      const x = spawnSync("ditto", ["-x", "-k", join(dir, MENU_ZIP), join(dir, "out")], { stdio: "ignore" });
      const built = join(dir, "out", "ckanban status.app");
      if (x.status !== 0 || !isMenuApp(built)) {
        warn("! Couldn't unpack the menu bar app.");
        return null;
      }
      const target = menuAppPath();
      const parent = dirname(target);
      mkdirSync(parent, { recursive: true });
      if (isMenuApp(target)) {
        spawnSync("pkill", ["-x", "ckanban-status"], { stdio: "ignore" });
        rmSync(target, { recursive: true });
      } else if (!lstatSync(parent).isDirectory() || lstatSync(target, { throwIfNoEntry: false })) {
        warn(`! Left ${target} alone because it isn't a known ckanban app.`);
        return null;
      }
      mkdirSync(target);
      // ditto copies across disks and keeps the signature's extended attributes.
      if (spawnSync("ditto", [built, target], { stdio: "ignore" }).status !== 0 || !isMenuApp(target)) {
        warn("! Couldn't put the menu bar app in place.");
        return null;
      }
      spawnSync("xattr", ["-dr", "com.apple.quarantine", target], { stdio: "ignore" });
      log(`✓ Installed the menu bar app (${target})`);
      return target;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    warn("! Couldn't download the menu bar app; the board works without it.");
    return null;
  }
}
