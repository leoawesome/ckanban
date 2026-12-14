// DELETE /api/board-browsers/:id/sites/:site (contracts/api.md): the user's Remove next to a site a board browser
// only saw on screen (a login page its window showed). The site leaves the list, the browser no longer needs sign-in
// for it, and its window no longer opens on it; only the user's own browser may do it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

let d: Daemon;

beforeAll(async () => {
  d = await startDaemon({
    before: ({ home }) => {
      const at = "2026-12-14T01:40:48.757Z";
      const browser = (id: string, name: string, extra: Record<string, unknown>) => ({
        id, name, createdAt: at, lastUsedAt: null, lastSite: null, keepRunning: false, signedIn: false, startUrl: null,
        check: null, sharing: "shared", default: false, ...extra,
      });
      writeFileSync(join(home, "board-browsers.json"), JSON.stringify({
        browsers: [
          browser("everyday", "Everyday", { default: true }),
          browser("work", "Work", {
            lastSite: { site: "claude.ai", at },
            check: { state: "out", site: "claude.ai", at },
            sites: { "claude.ai": "out" },
            handSignIns: { "google.com": at },
          }),
        ],
        running: {},
      }));
      for (const id of ["everyday", "work"]) mkdirSync(join(home, "browsers", id), { recursive: true });
    },
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("forget a site seen on screen", () => {
  test("only the user's browser may remove it", async () => {
    expect((await d.api("DELETE", "/api/board-browsers/work/sites/claude.ai", undefined, { origin: d.url })).status).toBe(403);
  });

  test("Remove takes it off and the browser no longer needs sign-in", async () => {
    const work = (s: any) => s.boardBrowsers.find((b: any) => b.id === "work");
    const before = await d.api("GET", "/api/browsers");
    expect(work(before.data)).toMatchObject({ signIn: "Needs sign-in", signInSite: "claude.ai" });
    expect((await asUser(d.url, "DELETE", "/api/board-browsers/work/sites/nope.example")).status).toBe(404);
    expect((await asUser(d.url, "DELETE", "/api/board-browsers/no-such/sites/claude.ai")).status).toBe(404);
    const r = await asUser(d.url, "DELETE", "/api/board-browsers/work/sites/claude.ai");
    expect(r.status).toBe(200);
    const b = work(r.data);
    expect(b.signIn).toBe("Not checked");
    expect(b.signInSite).toBeNull();
    expect(b.lastSite).toBeNull();
    expect(b.sites).toBeUndefined();
    expect(b.signedInByHand.map((h: any) => h.site)).toEqual(["google.com"]);
  }, MANY_USER_REQUESTS_MS);
});
