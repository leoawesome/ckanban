// Which Rust server the contract tests start, and how `bun run test` gets it without a release build.
//
// A check used to run scripts/build-rust.sh (a full release build: opt-level 3, thin LTO) in every ticket copy, then
// `cargo test` compiled it all again in debug: several GB of build files per copy, and four checks at once could stall
// the Mac for hours. Most tickets don't touch rust/ at all. So:
//
// - reused server: the copy's rust/ is committed and clean, and a binary built from that exact rust/ (same git tree,
//   same rustc) is in the shared cache (~/.cache/ckanban-test-bin/<key>/), or can be filled into it from a release
//   binary whose stamp (written by scripts/build-rust.sh) says it was built from that tree. No compile at all.
// - quick build: rust/ changed (or there is no version history to tell): `cargo build` with the dev profile, which
//   `cargo test` shares, so a check compiles the libraries once. The result goes into the cache when it has a key.
// - release build: CI, or CKANBAN_TEST_RELEASE=1: scripts/build-rust.sh as before.
//
// The chosen binary is linked into the copy at node_modules/.cache/ckanban-rs/ckanban-rs (never pointed at the main
// checkout's binary, which a landing ticket can replace mid-run). Living inside the copy matters: the server finds its
// source folder (web/dist, "running from source") by walking up from its own path, so it serves this copy's files.
// Any doubt means build.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type How = "reused" | "quick" | "release";
export interface Choice {
  how: How;
  /** The binary the contract tests start (inside the copy). */
  bin: string;
  /** One line for the log: which path the check took and why. */
  line: string;
  exitCode: number;
}

/** Cache entries kept: each is one server binary (about 40 MB); the oldest unused ones go first. */
const KEEP = 6;
/** The shared cache folder; CKANBAN_TEST_BIN_CACHE moves it (the tests of this file use a temp one). */
const cacheDir = () => process.env.CKANBAN_TEST_BIN_CACHE || join(homedir(), ".cache", "ckanban-test-bin");

function git(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : null;
}

function cargo(): string {
  if (process.env.CARGO) return process.env.CARGO;
  const home = join(homedir(), ".cargo", "bin", "cargo");
  return existsSync(home) ? home : "cargo";
}

export function rustc(cwd: string): string | null {
  const own = join(homedir(), ".cargo", "bin", "rustc");
  // From rust/, so rustup picks the pinned toolchain (rust-toolchain.toml).
  const r = spawnSync(existsSync(own) ? own : "rustc", ["-V"], { cwd: join(cwd, "rust"), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** git tree of rust/ at HEAD, only when nothing under rust/ is changed or untracked (ignored build output doesn't count). */
export function rustTree(cwd: string): string | null {
  const status = git(cwd, ["status", "--porcelain", "--untracked-files=all", "--", "rust"]);
  if (status === null || status !== "") return null;
  return git(cwd, ["rev-parse", "HEAD:rust"]);
}

/** The cache key: what the server is built from. Null when unsure (no git, rust/ changed, no rustc). */
export function serverKey(tree: string | null, rustcVersion: string | null): string | null {
  if (!tree || !rustcVersion) return null;
  return createHash("sha256").update(`${tree}\n${rustcVersion}\n`).digest("hex").slice(0, 24);
}

/** A stamp written by scripts/build-rust.sh next to its binary: "tree <hash>" and "rustc <version>" lines. */
export function parseStamp(text: string): { tree: string; rustc: string } | null {
  const tree = /^tree (\S+)$/m.exec(text)?.[1];
  const rustc = /^rustc (.+)$/m.exec(text)?.[1]?.trim();
  return tree && rustc ? { tree, rustc } : null;
}

function readText(p: string): string | null {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/** Put `src` into the cache as `<key>/ckanban-rs`, atomically (copy to a temp name, then rename). */
function store(key: string, src: string, how: string): string | null {
  const dir = join(cacheDir(), key);
  const dst = join(dir, "ckanban-rs");
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = `${dst}.${process.pid}.tmp`;
    copyFileSync(src, tmp);
    renameSync(tmp, dst);
    writeFileSync(join(dir, "built-by"), `${how}\n`);
    return dst;
  } catch {
    return null;
  }
}

/** Fill the cache from a release binary whose stamp matches, guarding against a rebuild during the copy. */
function fillFromRelease(key: string, tree: string, rustcVersion: string, bin: string): string | null {
  const stampPath = `${bin}.stamp`;
  const before = readText(stampPath);
  const s = before ? parseStamp(before) : null;
  if (!s || s.tree !== tree || s.rustc !== rustcVersion) return null;
  try {
    // build-rust.sh removes the stamp before it builds and writes it after signing: a binary newer than its stamp
    // is mid-rebuild.
    if (statSync(bin).mtimeMs > statSync(stampPath).mtimeMs) return null;
  } catch {
    return null;
  }
  const got = store(key, bin, "release");
  // Still the same stamp after the copy: the binary didn't change under us.
  if (!got || readText(stampPath) !== before) {
    if (got) rmSync(join(cacheDir(), key), { recursive: true, force: true });
    return null;
  }
  return got;
}

/** Keep the KEEP most recently used entries (a fixed small count; the folder never grows past it). */
function prune(): void {
  let entries: { dir: string; at: number }[] = [];
  try {
    entries = readdirSync(cacheDir()).map((n) => {
      const dir = join(cacheDir(), n);
      return { dir, at: statSync(dir).mtimeMs };
    });
  } catch {
    return;
  }
  entries.sort((a, b) => b.at - a.at);
  for (const e of entries.slice(KEEP)) rmSync(e.dir, { recursive: true, force: true });
}

/** Link (or copy) `src` to the copy's test binary path, replacing what was there. */
function place(cwd: string, src: string, copy = false): string {
  const dir = join(cwd, "node_modules", ".cache", "ckanban-rs");
  const dst = join(dir, "ckanban-rs");
  mkdirSync(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    if (copy) throw new Error("copy");
    linkSync(src, tmp);
  } catch {
    copyFileSync(src, tmp);
  }
  renameSync(tmp, dst);
  return dst;
}

/** The main checkout: the first entry of `git worktree list`. */
function mainCheckout(cwd: string): string | null {
  const out = git(cwd, ["worktree", "list", "--porcelain"]);
  const first = out?.split("\n").find((l) => l.startsWith("worktree "));
  return first ? first.slice("worktree ".length) : null;
}

function short(key: string): string {
  return key.slice(0, 12);
}

/**
 * Get the server for this check. Prints build output as it goes; the returned line says which path it took.
 * `release` forces scripts/build-rust.sh (CI, CKANBAN_TEST_RELEASE=1).
 */
export function chooseServer(cwd: string, release: boolean): Choice {
  const releaseBin = join(cwd, "rust", "target", "release", "ckanban-rs");
  if (release) {
    const t0 = Date.now();
    const r = spawnSync("/bin/bash", [join(cwd, "scripts", "build-rust.sh")], { cwd, stdio: "inherit" });
    const secs = Math.round((Date.now() - t0) / 1000);
    return { how: "release", bin: releaseBin, exitCode: r.status ?? 1, line: `Rust server: release build (${secs}s).` };
  }

  const tree = rustTree(cwd);
  const rv = tree ? rustc(cwd) : null;
  const key = serverKey(tree, rv);
  if (key && tree && rv) {
    const cached = join(cacheDir(), key, "ckanban-rs");
    let src: string | null = existsSync(cached) ? cached : null;
    let from = "cache";
    if (!src) {
      for (const root of new Set([cwd, mainCheckout(cwd)].filter((x): x is string => !!x))) {
        src = fillFromRelease(key, tree, rv, join(root, "rust", "target", "release", "ckanban-rs"));
        if (src) {
          from = root === cwd ? "this copy's release build" : "the main checkout's release build";
          break;
        }
      }
    }
    if (src) {
      const now = new Date();
      try {
        utimesSync(join(cacheDir(), key), now, now);
      } catch {}
      prune();
      return { how: "reused", bin: place(cwd, src), exitCode: 0, line: `Rust server: reused server ${short(key)} (rust/ unchanged, from ${from}); no compile.` };
    }
  }

  const why = !tree ? "rust/ has changes or no version history" : !rv ? "rustc not found" : "no built server for this rust/ yet";
  console.error(`Rust server: quick build (${why})…`);
  const t0 = Date.now();
  // A long TMPDIR breaks sccache's socket path (see scripts/build-rust.sh).
  const env = { ...process.env };
  if ((env.TMPDIR ?? "").length > 60 && existsSync("/tmp")) env.TMPDIR = "/tmp/";
  const r = spawnSync(cargo(), ["build"], { cwd: join(cwd, "rust"), stdio: "inherit", env });
  const secs = Math.round((Date.now() - t0) / 1000);
  const built = join(cwd, "rust", "target", "debug", "ckanban-rs");
  if (r.status !== 0 || !existsSync(built)) return { how: "quick", bin: built, exitCode: r.status || 1, line: `Rust server: quick build failed (${secs}s).` };
  // Cache it only if rust/ is still the tree we keyed (nothing edited during the build).
  let stored: string | null = null;
  if (key && rustTree(cwd) === tree) {
    stored = store(key, built, "quick");
    prune();
  }
  // Never link cargo's own output: the next build may rewrite that file in place while a test still runs it.
  return { how: "quick", bin: place(cwd, stored ?? built, !stored), exitCode: 0, line: `Rust server: quick build (${why}, ${secs}s).` };
}
