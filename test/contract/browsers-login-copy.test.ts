// Outside-in contract for copying logins from a Chrome profile into a board browser: /api/chrome-profiles,
// /api/chrome-profiles/:folder/sites, /api/board-browsers/:id/copy-logins and /copied-logins (contracts/api.md,
// "Browsers and devices"). The user's Chrome is a fixture under the daemon's HOME: a Local State and a Cookies database
// whose values are encrypted the way Chrome on a Mac does it. The Mac keychain is never asked (CKANBAN_NO_KEYCHAIN=1
// from daemon.ts, CKANBAN_TEST_CHROME_SAFE_STORAGE is the password), and no real Chrome starts (daemon.ts's stub exits
// at once, so a copy that needs the browser ends with its start error; the CDP half is a Rust unit test in
// login_copy.rs).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

let d: Daemon;
const PASSWORD = "contract-chrome-key";
const RUN = "x-ckanban-run";
// Every value starts with this, so one search finds a leak anywhere.
const SECRET = "LEAKCHECK";
let cookiesFile = "";
let cookiesBefore: Buffer;

function encrypt(host: string, value: string): Buffer {
  const key = pbkdf2Sync(PASSWORD, "saltysalt", 1003, 16, "sha1");
  const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  const plain = Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)]);
  return Buffer.concat([Buffer.from("v10"), c.update(plain), c.final()]);
}

function seedChrome(userHome: string) {
  const chrome = join(userHome, "Library/Application Support/Google/Chrome");
  mkdirSync(join(chrome, "Default/Network"), { recursive: true });
  writeFileSync(
    join(chrome, "Local State"),
    JSON.stringify({ profile: { info_cache: { Default: { name: "Leo" }, "Profile 1": { name: "Work" } }, profiles_order: ["Default", "Profile 1"] } }),
  );
  cookiesFile = join(chrome, "Default/Network/Cookies");
  const db = new Database(cookiesFile);
  db.run("CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)");
  db.run("INSERT INTO meta VALUES('version','24')");
  db.run(
    "CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, last_access_utc INTEGER, has_expires INTEGER, is_persistent INTEGER, priority INTEGER, samesite INTEGER, source_scheme INTEGER, source_port INTEGER, last_update_utc INTEGER)",
  );
  const far = 13_500_000_000_000_000;
  const add = db.prepare("INSERT INTO cookies VALUES(0, ?, '', ?, '', ?, '/', ?, 1, 1, 0, 1, 1, 1, 1, 2, 443, 0)");
  for (const [host, name] of [
    [".github.com", "user_session"],
    ["github.com", "__Host-sess"],
    [".github.com", "logged_in"],
    [".x.com", "auth_token"],
    [".google.com", "SID"],
    ["accounts.google.com", "LSID"],
    [".youtube.com", "LOGIN_INFO"],
  ] as const) {
    add.run(host, name, encrypt(host, `${SECRET}-${name}`), far);
  }
  db.close();
  cookiesBefore = readFileSync(cookiesFile);
}

beforeAll(async () => {
  d = await startDaemon({
    env: { CKANBAN_TEST_CHROME_SAFE_STORAGE: PASSWORD },
    before: ({ home }) => seedChrome(join(dirname(home), "home")),
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);

/** Every file under a folder (small test folders only). */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const st = statSync(p, { throwIfNoEntry: false });
    if (st?.isDirectory()) out.push(...filesUnder(p));
    else if (st?.isFile()) out.push(p);
  }
  return out;
}

describe("Chrome profiles and their sites", () => {
  test("are the user's only: a plain program or a run gets 403", async () => {
    expect((await d.api("GET", "/api/chrome-profiles")).status).toBe(403);
    expect((await d.api("GET", "/api/chrome-profiles/Default/sites", undefined, { [RUN]: "b/t_20260101_aaaa" })).status).toBe(403);
    expect((await d.api("POST", "/api/board-browsers/x/copy-logins", { profile: "Default", sites: ["x.com"] }, { origin: d.url })).status).toBe(403);
  });

  test("the user's browser reads them without an Origin (a same-origin GET sends none); a run's or huddle's header still gets 403", async () => {
    const noOrigin = { noOrigin: true };
    expect((await asUser(d.url, "GET", "/api/chrome-profiles", undefined, noOrigin)).status).toBe(200);
    expect((await asUser(d.url, "GET", "/api/chrome-profiles/Default/sites", undefined, noOrigin)).status).toBe(200);
    expect((await asUser(d.url, "GET", "/api/chrome-profiles", undefined, { noOrigin: true, headers: { [RUN]: "b/t_20260101_aaaa" } })).status).toBe(403);
    expect((await asUser(d.url, "GET", "/api/chrome-profiles/Default/sites", undefined, { noOrigin: true, headers: { "x-ckanban-huddle-agent": "h1" } })).status).toBe(403);
    // A change still needs the Origin, from the user's browser too.
    expect((await asUser(d.url, "POST", "/api/board-browsers", { name: "No origin" }, noOrigin)).status).toBe(403);
  }, MANY_USER_REQUESTS_MS);

  test("GET /api/chrome-profiles lists Local State's profiles in Chrome's order", async () => {
    const r = await user("GET", "/api/chrome-profiles");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ profiles: [{ folder: "Default", name: "Leo" }, { folder: "Profile 1", name: "Work" }] });
  });

  test("GET sites groups cookies by site, marks Google, and never sends a value", async () => {
    const r = await user("GET", "/api/chrome-profiles/Default/sites");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({
      profile: { folder: "Default", name: "Leo" },
      sites: [
        { site: "github.com", cookies: 3, google: false },
        { site: "google.com", cookies: 2, google: true },
        { site: "x.com", cookies: 1, google: false },
        { site: "youtube.com", cookies: 1, google: true },
      ],
    });
    expect(r.text).not.toContain(SECRET);
    // A profile with no cookie database has no sites.
    expect((await user("GET", "/api/chrome-profiles/Profile%201/sites")).data.sites).toEqual([]);
    expect((await user("GET", "/api/chrome-profiles/Nope/sites")).status).toBe(404);
    expect((await user("GET", "/api/chrome-profiles/..%2F..%2Fetc/sites")).status).toBe(400);
  });
});

describe("copy-logins into a board browser", () => {
  let id = "";

  test("checks the browser and the body first", async () => {
    expect((await user("POST", "/api/board-browsers/no-such/copy-logins", { profile: "Default", sites: ["x.com"] })).status).toBe(404);
    const add = await user("POST", "/api/board-browsers", { name: "Copied" });
    expect(add.status).toBe(200);
    id = add.data.added;
    expect((await user("POST", `/api/board-browsers/${id}/copy-logins`, { profile: "Default" })).status).toBe(400);
    expect((await user("POST", `/api/board-browsers/${id}/copy-logins`, { profile: "Default", sites: [] })).status).toBe(400);
    expect((await user("POST", `/api/board-browsers/${id}/copy-logins`, { profile: "../x", sites: ["x.com"] })).status).toBe(400);
    expect((await user("POST", `/api/board-browsers/${id}/copy-logins`, { profile: "Nope", sites: ["x.com"] })).status).toBe(404);
  });

  test("the user's browser reads copied-logins without an Origin; a run's header or a plain program still gets 403", async () => {
    const path = `/api/board-browsers/${id}/copied-logins`;
    const r = await asUser(d.url, "GET", path, undefined, { noOrigin: true });
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ sites: [], health: {} });
    expect((await asUser(d.url, "GET", path, undefined, { noOrigin: true, headers: { [RUN]: "b/t_20260101_aaaa" } })).status).toBe(403);
    expect((await d.api("GET", path)).status).toBe(403);
  }, MANY_USER_REQUESTS_MS);

  test("Google sites are never copied: only Google ticked starts no Chrome and copies nothing", async () => {
    const starts = d.chromeStarts().length;
    const r = await user("POST", `/api/board-browsers/${id}/copy-logins`, { profile: "Default", sites: ["google.com", "accounts.google.com", "youtube.com"] });
    expect(r.status).toBe(200);
    expect(r.data.copied).toEqual([]);
    expect(r.data.cookies).toBe(0);
    expect(r.data.google).toEqual(["google.com", "youtube.com"]);
    expect(r.data.handSignIn).toEqual(["google.com", "youtube.com"]);
    expect(r.data.message).toMatch(/Google can't be copied/);
    expect(d.chromeStarts().length).toBe(starts);
    expect((await user("GET", `/api/board-browsers/${id}/copied-logins`)).data).toEqual({ sites: [], health: {} });
  });

  test("other ticked sites are decrypted and written through the board browser, started hidden", async () => {
    const starts = d.chromeStarts().length;
    const r = await user("POST", `/api/board-browsers/${id}/copy-logins`, { profile: "Default", sites: ["github.com", "google.com"] });
    // The stub Chrome exits at once: the copy ends with the start error and nothing is recorded.
    expect(r.status).toBe(502);
    expect(r.text).not.toContain(SECRET);
    const s = d.chromeStarts();
    expect(s.length).toBe(starts + 1);
    expect(s[s.length - 1]).toContain("--headless=new");
    expect(s[s.length - 1]!.some((a) => a.includes(`browsers/${id}`))).toBe(true);
    expect((await user("GET", `/api/board-browsers/${id}/copied-logins`)).data).toEqual({ sites: [], health: {} });
  });

  test("copied-logins says which sites are signed out: end dates from the browser's own cookie file, marks from tasks", async () => {
    // The board browser's own jar (values are never read; this marker proves none is sent).
    const folder = join(d.home, "browsers", id);
    mkdirSync(join(folder, "Default/Network"), { recursive: true });
    const db = new Database(join(folder, "Default/Network/Cookies"));
    db.run("CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER, has_expires INTEGER, is_persistent INTEGER)");
    const chromeTime = (ms: number) => Math.round((ms / 1000 + 11_644_473_600) * 1e6);
    const now = Date.now();
    const add = db.prepare("INSERT INTO cookies VALUES(?, ?, 'BOARDJARVALUE', x'00', ?, 1, 1)");
    add.run(".github.com", "user_session", chromeTime(now + 60 * 86_400_000));
    add.run(".notion.so", "token_v2", chromeTime(now + 2 * 86_400_000));
    add.run(".x.com", "auth_token", chromeTime(now - 86_400_000));
    add.run(".google.com", "SID", chromeTime(now + 300 * 86_400_000));
    db.close();
    const old = new Date(now - 3 * 86_400_000).toISOString();
    writeFileSync(join(folder, "ckanban-copied-logins.json"), JSON.stringify({ sites: {
      "github.com": { from: "Leo", profile: "Default", at: old },
      "notion.so": { from: "Work", at: old },
      "x.com": { from: "Leo", profile: "Default", at: old },
    } }));
    // A task stopped at Google's sign-in page (sign-in pause).
    writeFileSync(join(folder, "ckanban-signed-out.json"), JSON.stringify({ sites: { "google.com": { site: "accounts.google.com", at: old } } }));
    const r = await user("GET", `/api/board-browsers/${id}/copied-logins`);
    expect(r.status).toBe(200);
    expect(r.data.sites).toEqual([
      { site: "github.com", from: "Leo", at: old, profile: "Default" },
      { site: "notion.so", from: "Work", at: old, profile: "Profile 1" },
      { site: "x.com", from: "Leo", at: old, profile: "Default" },
    ]);
    expect(r.data.health["github.com"]).toMatchObject({ state: "in", reason: null });
    expect(r.data.health["notion.so"]).toMatchObject({ state: "endsSoon", reason: null });
    expect(typeof r.data.health["notion.so"].endsAt).toBe("string");
    expect(r.data.health["x.com"]).toEqual({ state: "out", endsAt: null, reason: "ranOut", markedAt: null });
    expect(r.text).not.toContain("BOARDJARVALUE");
    expect(r.text).not.toContain("user_session");
    expect(r.text).not.toContain(SECRET);
    // The board browser's cookie file is only read.
    expect(readdirSync(join(folder, "Default/Network"))).toEqual(["Cookies"]);
  });

  test("no cookie value reaches daemon.log or any file of the board, and the user's Chrome is unchanged", () => {
    expect(d.log()).not.toContain(SECRET);
    for (const f of filesUnder(d.home)) expect(readFileSync(f).includes(SECRET)).toBe(false);
    expect(readFileSync(cookiesFile).equals(cookiesBefore)).toBe(true);
    // No journal or lock file was left next to the user's database.
    expect(readdirSync(dirname(cookiesFile))).toEqual(["Cookies"]);
  });
});
