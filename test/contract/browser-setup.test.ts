// Outside-in contract for the one-time setup of board-browsers.json (contracts/data-files.md, "One-time setup"): a data
// folder from before browsers had a default, a sharing mode and the own-Chrome opt-in. Every browser is kept, WhatsApp
// ones become one-task-at-a-time, a default is picked (or an empty "Everyday" browser made), and the opt-in goes on
// only when a board, schedule or ticket already picks the user's own Chrome, whose picks stay byte for byte.
// No real Chrome ever starts (the daemon's Chrome is the stub from daemon.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { asUser } from "./user-browser";

const AT = "2026-11-01T10:00:00.000Z";
const old = (id: string, name: string, keepRunning = false) => ({
  id, name, createdAt: AT, lastUsedAt: null, lastSite: null, keepRunning, signedIn: true, startUrl: null, check: null,
});

/** Board browsers as saved before the setup existed, with their folders. */
function seedBrowsers(home: string, list: ReturnType<typeof old>[]) {
  for (const b of list) mkdirSync(join(home, "browsers", b.id), { recursive: true });
  writeFileSync(join(home, "board-browsers.json"), JSON.stringify({ browsers: list, running: {} }, null, 2));
}

function seedBoard(home: string, project: string, slug: string, extra: Record<string, unknown>) {
  mkdirSync(join(home, "profiles", slug, "tickets"), { recursive: true });
  const p = { name: slug, slug, path: project, baseBranch: "", model: null, createdAt: AT, ...extra };
  writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify(p, null, 2) + "\n");
}

const daemons: Daemon[] = [];
afterAll(async () => {
  for (const d of daemons) await d.stop();
}, 30_000);

async function start(before: (dirs: { home: string; project: string }) => void) {
  const d = await startDaemon({ before });
  daemons.push(d);
  const setupDone = () => {
    try {
      return JSON.parse(readFileSync(join(d.home, "board-browsers.json"), "utf8")).setup === 1;
    } catch {
      return false; // not written yet
    }
  };
  await until(setupDone, 15_000, "the setup to run");
  return d;
}

describe("board browser setup", () => {
  test("only WhatsApp browsers and Chrome picks: Everyday is made the default, own Chrome goes on, picks stay", async () => {
    const profile = { browsers: [{ kind: "chrome", id: "dev-work-1" }], chrome: "dev-work-1" };
    const ticket = "---\nid: t_20261101_post\ntitle: \"Post\"\nstatus: done\nchrome: ask\nbrowsers:\n  - kind: ask\n---\nbody\n";
    const schedule = JSON.stringify({ id: "aaaaaaaa", name: "x", browsers: [{ kind: "board", id: "personal-whatsapp" }] }, null, 2) + "\n";
    const d = await start(({ home, project }) => {
      seedBrowsers(home, [old("fatt-interior-whatsapp", "Fatt Interior WhatsApp", true), old("personal-whatsapp", "Personal WhatsApp")]);
      seedBoard(home, project, "posting", profile);
      mkdirSync(join(home, "profiles", "posting", "tickets", "t_20261101_post"), { recursive: true });
      writeFileSync(join(home, "profiles", "posting", "tickets", "t_20261101_post", "ticket.md"), ticket);
      mkdirSync(join(home, "profiles", "posting", "schedules"), { recursive: true });
      writeFileSync(join(home, "profiles", "posting", "schedules", "aaaaaaaa.json"), schedule);
    });
    const v = (await d.api("GET", "/api/board-browsers")).data;
    expect(v.boardBrowsers.map((b: any) => [b.id, b.sharing, b.default])).toEqual([
      ["fatt-interior-whatsapp", "single", false],
      ["personal-whatsapp", "single", false],
      ["everyday", "shared", true],
    ]);
    expect(v.boardBrowsers[2]).toMatchObject({ name: "Everyday", note: "", signedIn: false });
    expect(v.boardBrowsers[0]).toMatchObject({ name: "Fatt Interior WhatsApp", keepRunning: true, signedIn: true, note: "" });
    expect(v.ownChrome).toBe(true);
    expect(statSync(join(d.home, "browsers", "everyday")).isDirectory()).toBe(true);
    // Picks are left exactly as they were.
    expect(JSON.parse(readFileSync(join(d.home, "profiles", "posting", "profile.json"), "utf8"))).toMatchObject(profile);
    expect(readFileSync(join(d.home, "profiles", "posting", "tickets", "t_20261101_post", "ticket.md"), "utf8")).toBe(ticket);
    expect(readFileSync(join(d.home, "profiles", "posting", "schedules", "aaaaaaaa.json"), "utf8")).toBe(schedule);
    expect(v.boards).toContainEqual({ slug: "posting", name: "posting", chrome: "dev-work-1", browsers: profile.browsers, allowed: expect.any(Array), missing: expect.any(Array) });
    // Its Chrome picks can still be saved again.
    expect((await asUser(d.url, "PATCH", "/api/profiles/posting", { chrome: "ask" })).status).toBe(200);
  }, 60_000);

  test("a browser that isn't WhatsApp becomes the default; board picks only: own Chrome stays off", async () => {
    const d = await start(({ home, project }) => {
      seedBrowsers(home, [old("shop-whatsapp", "Shop WhatsApp"), old("work", "Work"), old("home", "Home")]);
      seedBoard(home, project, "plain", { browsers: [{ kind: "board", id: "work" }], chrome: null });
    });
    const v = (await d.api("GET", "/api/board-browsers")).data;
    expect(v.boardBrowsers.map((b: any) => [b.id, b.sharing, b.default])).toEqual([
      ["shop-whatsapp", "single", false],
      ["work", "shared", true],
      ["home", "shared", false],
    ]);
    expect(v.ownChrome).toBe(false);
    const file = JSON.parse(readFileSync(join(d.home, "board-browsers.json"), "utf8"));
    expect(file).toMatchObject({ ownChrome: false, setup: 1 });
    expect(d.chromeStarts()).toEqual([]);
  }, 60_000);
});
