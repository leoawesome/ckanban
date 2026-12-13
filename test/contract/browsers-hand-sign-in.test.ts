// Outside-in contract for sites signed in to by hand in a board browser's window (contracts/api.md, "Browsers and
// devices": `signedInByHand`; contracts/data-files.md: `handSignIns` in board-browsers.json). The file keeps site
// names and times only; the view lists them newest first, each marked logged out when the sign-in check finds that
// site's login page. No real Chrome ever starts (the daemon's Chrome is the stub from daemon.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
import { asUser } from "./user-browser";

const AT = "2026-11-01T10:00:00.000Z";
const LATER = "2026-11-02T10:00:00.000Z";

let d: Daemon;
afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("hand sign-ins", () => {
  test("listed newest first, a Google login page marks google.com logged out, and the file keeps them", async () => {
    d = await startDaemon({
      before: ({ home }) => {
        const shop = {
          id: "shop-google", name: "Shop Google", createdAt: AT, lastUsedAt: null, lastSite: null, keepRunning: false,
          signedIn: false, startUrl: null, check: { state: "out", site: "accounts.google.com", at: LATER },
          sites: { "accounts.google.com": "out", "news.example.com": "in" },
          handSignIns: { "google.com": AT, "shop.example.com": LATER },
          note: "", sharing: "shared", default: true,
        };
        const plain = { ...shop, id: "plain", name: "Plain", sites: { "news.example.com": "in" }, check: null, default: false };
        delete (plain as Record<string, unknown>).handSignIns;
        for (const id of ["shop-google", "plain"]) mkdirSync(join(home, "browsers", id), { recursive: true });
        writeFileSync(join(home, "board-browsers.json"), JSON.stringify({ browsers: [shop, plain], running: {}, ownChrome: false, setup: 1 }, null, 2));
      },
    });
    const v = (await d.api("GET", "/api/board-browsers")).data;
    const shop = v.boardBrowsers.find((b: any) => b.id === "shop-google");
    expect(shop.signedInByHand).toEqual([
      { site: "shop.example.com", at: LATER, loggedOut: false },
      { site: "google.com", at: AT, loggedOut: true },
    ]);
    expect(shop.handSignIns).toBeUndefined();
    // A site only visited (news.example.com) is no hand sign-in.
    expect(v.boardBrowsers.find((b: any) => b.id === "plain").signedInByHand).toEqual([]);
    // Saved again (a rename): the names and times stay, nothing else is added.
    expect((await asUser(d.url, "PATCH", "/api/board-browsers/shop-google", { name: "Shop" })).status).toBe(200);
    const file = JSON.parse(readFileSync(join(d.home, "board-browsers.json"), "utf8"));
    expect(file.browsers.find((b: any) => b.id === "shop-google").handSignIns).toEqual({ "google.com": AT, "shop.example.com": LATER });
    expect(file.browsers.find((b: any) => b.id === "plain").handSignIns).toBeUndefined();
    expect(d.chromeStarts()).toEqual([]);
  }, 60_000);
});
