// Also imported before bun test starts. Keep daemon and contract imports out of this module.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(c => c && existsSync(c));

export async function pageKey(repo: string) {
  const hash = createHash("sha256");
  const inputs = ["web/index.html", "web/share.html", "web/package.json", "web/vite.config.ts", "web/tsconfig.json",
    // joinText.ts imports the same faces as the server.
    "rust/board/crates/prompts/src/team/role-faces.json"];
  for (const file of ["web/bun.lockb", "web/bun.lock", "web/.env", "web/.env.local", "web/.env.production", "web/.env.production.local"]) {
    if (existsSync(join(repo, file))) inputs.push(file);
  }
  function collect(dir: string) {
    for (const entry of readdirSync(join(repo, dir), { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const file = join(dir, entry.name);
      if (entry.isDirectory()) collect(file);
      else inputs.push(file);
    }
  }
  collect("web/src");
  if (existsSync(join(repo, "web/public"))) collect("web/public");
  for (const file of inputs.sort()) {
    const data = await readFile(join(repo, file));
    hash.update(file + "\0" + data.length + "\0").update(data);
  }
  return hash.digest("hex");
}

// Publish the PID in the same operation that takes the lock. An interrupted writer can't leave an empty lock.
function take(lock: string) {
  try {
    symlinkSync(String(process.pid), lock);
    return true;
  } catch (err: any) {
    if (err.code !== "EEXIST") throw err;
  }
  try {
    const pid = Number(readlinkSync(lock));
    try { process.kill(pid, 0); } catch (err: any) {
      if (err.code === "ESRCH") unlinkSync(lock);
    }
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
  }
  return false;
}

export function prunePages(cache: string) {
  const cutoff = Date.now() - 24 * 60 * 60_000;
  const pages = readdirSync(cache).filter(name => /^[a-f0-9]{64}$/.test(name))
    .map(name => join(cache, name)).map(dir => ({ dir, at: statSync(dir).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { dir, at } of pages.slice(6)) {
    if (at >= cutoff || !take(dir + ".lock")) continue;
    try {
      // A worker may have requested this page since we listed the cache.
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
    } finally {
      unlinkSync(dir + ".lock");
    }
  }
}

// The runner supplies a signal and waits outside the tests. A direct trial has a 180s setup hook.
export async function preparePage(repo: string, signal?: AbortSignal) {
  const cache = process.env.CKANBAN_TEST_PAGE_CACHE || join(tmpdir(), "ckanban-trial-pages");
  const dir = join(cache, await pageKey(repo));
  mkdirSync(cache, { recursive: true });
  const lock = dir + ".lock";
  const deadline = signal ? Infinity : Date.now() + 130_000;
  signal?.throwIfAborted();
  while (!take(lock)) {
    if (Date.now() >= deadline) throw new Error("Trial waiting for web build lock timed out");
    await Bun.sleep(200);
    signal?.throwIfAborted();
  }
  try {
    if (existsSync(join(dir, "index.html"))) {
      const now = new Date();
      utimesSync(dir, now, now);
      return { dir, built: false };
    }
    const making = mkdtempSync(dir + ".");
    try {
      const web = join(repo, "web");
      const p = Bun.spawn([join(web, "node_modules/.bin/vite"), "build", "--outDir", making, "--emptyOutDir"], {
        cwd: web, env: { ...process.env, NODE_ENV: "production" }, stdout: "ignore", stderr: "pipe",
      });
      const stop = () => p.kill();
      signal?.addEventListener("abort", stop);
      try {
        const result = Promise.all([new Response(p.stderr).text(), p.exited]);
        const [said, code] = signal ? await result : await setupStep("Vite build", result, 120_000);
        signal?.throwIfAborted();
        if (code || !existsSync(join(making, "index.html"))) throw new Error("Trial page build failed:\n" + said);
      } catch (error) {
        p.kill();
        throw error;
      } finally {
        signal?.removeEventListener("abort", stop);
      }
      renameSync(making, dir);
    } finally {
      rmSync(making, { recursive: true, force: true });
    }
  } finally {
    unlinkSync(lock);
  }
  try { prunePages(cache); } catch {} // Concurrent cleanup mustn't fail a successful build.
  return { dir, built: true };
}

export async function setupStep<T>(name: string, work: Promise<T>, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Trial ${name} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}
