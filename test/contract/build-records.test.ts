// The hourly clean-up of replaced Rust build records (rust/board/crates/git/src/git/build_records.rs), on a real server:
// it runs after a start, and how much space is free changes nothing about what goes.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, type Daemon } from "./daemon";

const DAY = 86_400_000;
const REL = "rust/target/local";
const daemons: { d: Daemon; project: string }[] = [];

function touch(path: string, daysAgo: number) {
  const at = new Date(Date.now() - daysAgo * DAY);
  utimesSync(path, at, at);
}

/** One build record as cargo writes it, its built file (the symbol names the crate's id) and its set. */
function record(root: string, name: string, hash: string, dep: string, id: { symbol: string; set: string }, daysAgo: number) {
  const dir = join(root, REL, "build", "core", hash);
  const prints = join(dir, "fingerprint");
  mkdirSync(prints, { recursive: true });
  mkdirSync(join(dir, "out"));
  const kind = { rustc: 1, features: "[]", target: 5, profile: name.startsWith("test") ? 8 : 7, path: 3, rustflags: [], config: 1, compile_kind: 0 };
  writeFileSync(join(prints, `${name}.json`), JSON.stringify({ ...kind, deps: [[dep.length, dep, false, 9]] }));
  writeFileSync(join(prints, name), hash);
  writeFileSync(join(prints, "invoked.timestamp"), "");
  touch(join(prints, "invoked.timestamp"), daysAgo);
  writeFileSync(join(dir, "out", `core-${hash}.d`), "");
  writeFileSync(join(dir, "out", `core-${hash}`), `_RNvCs${id.symbol}_4core4main`);
  const session = join(root, REL, "incremental", `core-${id.set}`, "s-1");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "query-cache.bin"), "x");
  touch(session, daysAgo);
  touch(join(session, ".."), daysAgo);
}

/** The compiler's id `n + 2` as symbols (base 62) and set names (base 36) write it. */
const id = (n: number) => ({ symbol: "0123456789abcdefghijklmnopqrstuvwxyz"[n]!, set: (n + 2).toString(36).padStart(13, "0") });

function fill(root: string) {
  mkdirSync(join(root, REL), { recursive: true });
  writeFileSync(join(root, "rust", "Cargo.lock"), "");
  writeFileSync(join(root, "rust", "Cargo.toml"), '[package]\nname = "core"\n');
  writeFileSync(join(root, REL, ".cargo-lock"), "");
  record(root, "lib-core", "00000000000000a1", "old", id(11), 10);
  record(root, "test-lib-core", "00000000000000a2", "old", id(12), 10);
  // Built over an hour after the Cargo files changed. A file put in place now counts as changed now, so: in 2 hours.
  record(root, "lib-core", "00000000000000b1", "newer", id(13), -0.1);
  record(root, "test-lib-core", "00000000000000b2", "newer", id(14), -0.1);
}

const sets = (root: string) => readdirSync(join(root, REL, "incremental")).sort();

beforeAll(async () => {
  await Promise.all(
    ["1", "900"].map(async (free) => {
      const d = await startDaemon({ env: { CKANBAN_FAKE_FREE_GB: free } });
      // Not the server's own working folder: that one counts as in use.
      const project = join(d.home, "..", "rust-project");
      mkdirSync(project);
      fill(project);
      daemons.push({ d, project });
      expect((await d.api("POST", "/api/profiles", { name: "Rust", path: project })).status).toBe(201);
      d.kill();
      await d.respawn();
    }),
  );
}, 60_000);

afterAll(async () => {
  await Promise.all(daemons.map(({ d }) => d.stop()));
}, 30_000);

test("the same replaced sets go with 1 GB free as with plenty, the current ones stay", async () => {
  const low = await Promise.all(daemons.map(async ({ d }) => (await d.api("GET", "/api/disk")).data.low));
  expect(low.toSorted()).toEqual([false, true]);
  for (const { d, project } of daemons) {
    const end = Date.now() + 20_000;
    while (sets(project).length > 2 && Date.now() < end) await Bun.sleep(100);
    expect(sets(project)).toEqual([`core-${id(13).set}`, `core-${id(14).set}`]);
    expect(existsSync(join(project, REL, "build", "core", "00000000000000a1", "out"))).toBe(true);
    expect(d.log()).toContain("build records: removed 2 replaced sets");
  }
}, 60_000);
