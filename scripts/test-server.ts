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
//   A fresh copy's build folder starts from a shared, copy-on-write clone of the libraries (seedFrom, below), so only
//   our own crates and what really differs compile.
// - release build: CI, or CKANBAN_TEST_RELEASE=1: scripts/build-rust.sh as before.
//
// The chosen binary is linked into the copy at node_modules/.cache/ckanban-rs/ckanban-rs (never pointed at the main
// checkout's binary, which a landing ticket can replace mid-run). Living inside the copy matters: the server finds its
// source folder (web/dist, "running from source") by walking up from its own path, so it serves this copy's files.
// Any doubt means build.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

/** Files outside rust/ that the server builds in (include_str!); keep in step with BUILT_IN in scripts/build-rust.sh. */
export const BUILT_IN = ["contracts/looks.md"];

/**
 * What the server is built from: git tree of rust/ at HEAD, plus each BUILT_IN file's blob, only when none of them is
 * changed or untracked (ignored build output doesn't count). "<tree>" alone when no BUILT_IN file is in HEAD.
 */
export function rustTree(cwd: string): string | null {
  const status = git(cwd, ["status", "--porcelain", "--untracked-files=all", "--", "rust", ...BUILT_IN]);
  if (status === null || status !== "") return null;
  const tree = git(cwd, ["rev-parse", "HEAD:rust"]);
  if (!tree) return null;
  const blobs = BUILT_IN.map((f) => git(cwd, ["rev-parse", "--verify", "-q", `HEAD:${f}`])).filter((b): b is string => !!b);
  return [tree, ...blobs].join("+");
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

// Seeding a fresh copy's build folder.
//
// A quick build in a new ticket copy starts with an empty rust/target/debug, so cargo runs rustc for all ~190 library
// crates (from sccache when they are still in its cache, a full compile when not) and their build scripts, before it
// compiles our own crates. A copy whose build folder doesn't exist yet now starts from a copy-on-write clone (APFS
// clonefile: no disk used until a file changes) of a shared one holding only those libraries, and cargo's own
// freshness checks decide what to rebuild. Measured on a one-line rust/board change (before the board was split into
// crates): 58 s without, 35 s with.
//
// Never a stale server: the seed holds no unit of our own crates (ckanban-rs, ckanban-core and every ckanban-board
// crate: `ownCrates` reads them from rust/Cargo.toml's workspace members). Cargo judges our own crates by file times,
// and a seed built after this copy's checkout would make another copy's build look fresh, so they are removed when the seed is saved, checked again before it is used, and always compiled here
// from this copy's sources. A library unit is identified by its name, version, features, profile and rustc, never by
// file times, so a reused one is exactly the one cargo asked for (and anything else is rebuilt as usual).
// Without APFS cloning (or with the seed on another volume) nothing is seeded: the build runs as before.

/** Seeds kept: each is one Cargo.lock's libraries (about 1.3 GB, shared with the copies cloned from it). */
const KEEP_SEEDS = 2;
const seedDir = () => process.env.CKANBAN_TEST_BUILD_SEED || join(homedir(), ".cache", "ckanban-test-build");
/** Files at the top of a build folder that are cargo's own locks, never part of a seed. */
const CARGO_LOCKS = [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"];

/** The seed key: what the libraries are built from. Null without a Cargo.lock or rustc (then no seeding). */
export function seedKey(cwd: string, rustcVersion: string | null): string | null {
  const lock = readText(join(cwd, "rust", "Cargo.lock"));
  if (!lock || !rustcVersion) return null;
  return createHash("sha256").update(`${rustcVersion}\n${process.arch}\n${lock}`).digest("hex").slice(0, 24);
}

/** Our own crates' names (rust/Cargo.toml and its workspace members), in the forms cargo names their files. */
export function ownCrates(cwd: string): string[] {
  const root = readText(join(cwd, "rust", "Cargo.toml"));
  if (!root) return [];
  const dirs = ["."];
  const members = /^members\s*=\s*\[([^\]]*)\]/m.exec(root)?.[1];
  for (const m of members?.matchAll(/"([^"]+)"/g) ?? []) dirs.push(m[1]!);
  const names = new Set<string>();
  for (const d of new Set(dirs)) {
    const text = d === "." ? root : readText(join(cwd, "rust", d, "Cargo.toml"));
    const name = text && /^\[package\][^[]*?^name\s*=\s*"([^"]+)"/ms.exec(text)?.[1];
    if (name) names.add(name).add(name.replace(/-/g, "_"));
  }
  return [...names];
}

/**
 * Entries of a build folder that belong to our own crates, as paths relative to it: old layout (.fingerprint/,
 * deps/, build/ with `<name>-<hash>`) and new (build/<name>/<hash>/), top-level outputs, incremental data, locks.
 */
export function ownUnits(debug: string, crates: string[]): string[] {
  const mine = (n: string) => crates.some((c) => n === c || n === `lib${c}` || n.startsWith(`${c}-`) || n.startsWith(`${c}.`) || n.startsWith(`lib${c}-`) || n.startsWith(`lib${c}.`));
  const out: string[] = [];
  const list = (d: string) => {
    try {
      return readdirSync(join(debug, d));
    } catch {
      return [];
    }
  };
  for (const n of list(".")) if (mine(n) || n === "incremental" || CARGO_LOCKS.includes(n)) out.push(n);
  for (const d of [".fingerprint", "deps", "build", "examples"]) for (const n of list(d)) if (mine(n)) out.push(join(d, n));
  return out;
}

/** Copy-on-write clone of a folder (APFS clonefile through `cp -c`). False, with nothing left behind, when it can't. */
function cloneDir(src: string, dst: string): boolean {
  if (process.platform !== "darwin") return false;
  try {
    // cp -c falls back to a full copy where cloning isn't supported: only clone within one volume, after a probe.
    const parent = join(dst, "..");
    mkdirSync(parent, { recursive: true });
    if (statSync(src).dev !== statSync(parent).dev) return false;
    const probe = join(parent, `.clone-probe-${process.pid}`);
    try {
      writeFileSync(`${probe}.src`, "x");
      copyFileSync(`${probe}.src`, probe, fsConstants.COPYFILE_FICLONE_FORCE);
    } finally {
      rmSync(probe, { force: true });
      rmSync(`${probe}.src`, { force: true });
    }
    const r = spawnSync("/bin/cp", ["-c", "-R", "-p", src, dst], { stdio: ["ignore", "ignore", "pipe"] });
    if (r.status === 0) return true;
  } catch {}
  rmSync(dst, { recursive: true, force: true });
  return false;
}

export interface Seed {
  key: string | null;
  used: boolean;
  /** For the log, before the build. */
  line: string;
  /** For the final choice line. */
  short: string;
}

/** Start this copy's rust/target/debug from the shared seed, when the folder doesn't exist yet and a seed fits. */
export function seedFrom(cwd: string, rustcVersion: string | null): Seed {
  const key = seedKey(cwd, rustcVersion);
  const no = (why: string): Seed => ({ key, used: false, line: `no shared libraries reused (${why}).`, short: "nothing reused" });
  const debug = join(cwd, "rust", "target", "debug");
  if (existsSync(debug)) return { key, used: false, line: "this copy's own earlier build reused; cargo rebuilds what changed.", short: "own build folder" };
  if (!key) return no("no Cargo.lock or rustc");
  const crates = ownCrates(cwd);
  if (!crates.length) return no("couldn't tell our own crates");
  const src = join(seedDir(), key, "debug");
  if (!existsSync(src)) return no(`none saved yet for this Cargo.lock and rustc, ${short(key)}`);
  // A seed holding any unit of our own crates is never used (see above).
  if (ownUnits(src, crates).length) return no(`seed ${short(key)} holds our own crates`);
  const tmp = `${debug}.seed-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  if (!cloneDir(src, tmp)) return no("copy-on-write cloning not available here");
  try {
    renameSync(tmp, debug);
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    return no("couldn't place the seed");
  }
  try {
    const now = new Date();
    utimesSync(join(seedDir(), key), now, now);
  } catch {}
  return {
    key,
    used: true,
    line: `build folder seeded with the shared libraries ${short(key)} (same Cargo.lock and rustc; our own crates always compile here, cargo rebuilds anything else that differs).`,
    short: `libraries reused from shared seed ${short(key)}`,
  };
}

/** Save this copy's libraries as the seed for its key (once per key), without our own crates. */
export function saveSeed(cwd: string, key: string): boolean {
  const dst = join(seedDir(), key);
  if (existsSync(dst)) return false;
  const crates = ownCrates(cwd);
  if (!crates.length) return false;
  const tmp = `${dst}.${process.pid}.tmp`;
  rmSync(tmp, { recursive: true, force: true });
  if (!cloneDir(join(cwd, "rust", "target", "debug"), join(tmp, "debug"))) {
    rmSync(tmp, { recursive: true, force: true });
    return false;
  }
  for (const rel of ownUnits(join(tmp, "debug"), crates)) rmSync(join(tmp, "debug", rel), { recursive: true, force: true });
  try {
    if (ownUnits(join(tmp, "debug"), crates).length) throw new Error("own crates left");
    renameSync(tmp, dst);
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    return false;
  }
  // Keep the KEEP_SEEDS most recently used (a fixed small count).
  try {
    const all = readdirSync(seedDir())
      .filter((n) => {
        // A save cut off midway leaves a .tmp folder: gone after an hour.
        if (!n.endsWith(".tmp")) return true;
        if (Date.now() - statSync(join(seedDir(), n)).mtimeMs > 3_600_000) rmSync(join(seedDir(), n), { recursive: true, force: true });
        return false;
      })
      .map((n) => ({ dir: join(seedDir(), n), at: statSync(join(seedDir(), n)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const e of all.slice(KEEP_SEEDS)) rmSync(e.dir, { recursive: true, force: true });
  } catch {}
  return true;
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
  // A fresh copy starts its build folder from the shared libraries (see seedFrom); cargo decides what to rebuild.
  const seed = seedFrom(cwd, rv ?? rustc(cwd));
  console.error(`Rust server: ${seed.line}`);
  // A long TMPDIR breaks sccache's socket path (see scripts/build-rust.sh).
  const env = { ...process.env };
  if ((env.TMPDIR ?? "").length > 60 && existsSync("/tmp")) env.TMPDIR = "/tmp/";
  const r = spawnSync(cargo(), ["build"], { cwd: join(cwd, "rust"), stdio: "inherit", env });
  const secs = Math.round((Date.now() - t0) / 1000);
  const built = join(cwd, "rust", "target", "debug", "ckanban-rs");
  if (r.status !== 0 || !existsSync(built)) return { how: "quick", bin: built, exitCode: r.status || 1, line: `Rust server: quick build failed (${secs}s; ${seed.short}).` };
  const saved = seed.key && !seed.used ? saveSeed(cwd, seed.key) : false;
  // Cache it only if rust/ is still the tree we keyed (nothing edited during the build).
  let stored: string | null = null;
  if (key && rustTree(cwd) === tree) {
    stored = store(key, built, "quick");
    prune();
  }
  // Never link cargo's own output: the next build may rewrite that file in place while a test still runs it.
  return { how: "quick", bin: place(cwd, stored ?? built, !stored), exitCode: 0, line: `Rust server: quick build (${why}, ${secs}s; ${seed.short}${saved ? "; saved its libraries for the next copy" : ""}).` };
}
