/** A teammate's visit to another board (chatpage-trips.test.ts) and that board's browser: its turn, and a sign-in only the user can do. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { LIVE_CHROME } from "./live-chrome";
import { asUser } from "./user-browser";

const chat = `/api/chat-page/chats/${defaultId}`;
let d: Daemon, dir: string;
const user = (m: string, p: string, b?: unknown) => asUser(d.url, m, p, b);
const line = async () => (await user("GET", chat)).data.trips[0];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ck-contract-trips-browser-"));
  d = await startRoomDaemon({
    stubs: { "google-chrome": LIVE_CHROME },
    env: { FAKE_TRANSCRIPT: "1", FAKE_PLAN_FILE: join(dir, "plan.json"), CKANBAN_TICK_MS: "200", CKANBAN_CHAT_WAKE_MS: "500" },
    before({ home, project }) {
      for (const slug of ["one", "two"]) {
        mkdirSync(join(project, slug), { recursive: true });
        mkdirSync(join(home, "profiles", slug), { recursive: true });
        writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name: slug === "two" ? "Flower shop" : "One", slug, path: join(project, slug), workspace: "folder", createdAt: "2026-09-01T08:00:00.000Z" }));
      }
      mkdirSync(join(home, "chat-page"));
      writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "one" }));
    },
  });
  expect((await user("POST", "/api/board-browsers", { name: "Solo", sharing: "single" })).data.added).toBe("solo");
  expect((await user("PATCH", "/api/profiles/two", { browsers: [{ kind: "board", id: "solo" }] })).status).toBe(200);
}, 60_000);
afterAll(async () => { await d?.stop(); rmSync(dir, { recursive: true, force: true }); }, 30_000);

test("it waits in line for a busy browser, asks for a sign-in on its line, and goes on by itself", async () => {
  const gate = join(dir, "gate");
  writeFileSync(join(dir, "plan.json"), JSON.stringify([
    { match: "Read the sales page", calls: [{ method: "GET", path: "/api/profiles", waitFile: gate }], text: "52 euro." },
    { match: "Back from your visits", text: "It was 52 euro." },
    { match: "How much today?", calls: [{ method: "POST", path: `${chat}/trips`, body: { board: "two", ask: "Read the sales page" } }], text: "Looking." },
  ]));
  const ticket = (await d.api("POST", "/api/profiles/two/tickets", { title: "Weekly stock check", body: "x" })).data.id;
  const hold = (action: string) => d.api("POST", `/api/profiles/two/tickets/${ticket}/devices`, { action, names: ["solo"], waitMs: 0 }, { "x-ckanban-run": `two/${ticket}` });
  expect((await hold("take")).status).toBe(200);
  await user("POST", `${chat}/messages`, { text: "How much today?", typed: true });
  const run: any = await until(() => (existsSync(d.env.FAKE_ARGS_FILE!) ? readJsonl(d.env.FAKE_ARGS_FILE!) : []).find((x: any) => x.prompt?.startsWith("Read the sales page")), 20_000, "the visit");
  const all = run.args.map((a: string) => (a.endsWith(".json") && existsSync(a) ? readFileSync(a, "utf8") : a)).join(" ");
  const token = /"--claim",\s*"([^"]+)"/.exec(all)?.[1];
  expect(token, all.slice(0, 3000)).toBeTruthy();
  expect(all).toContain('"--trip"');

  const claim = d.api("POST", "/api/board-browsers/solo/claim", { token });
  const waits = await until(async () => (await line())?.waits, 10_000, "its place in line");
  expect(waits).toEqual({ browser: "Solo", by: { title: "Weekly stock check", since: expect.any(String) } });
  await hold("release");
  expect((await claim).status).toBe(200);
  expect((await line()).waits).toBeNull();
  const [holder] = (await d.api("GET", "/api/devices")).data.find((v: any) => v.name === "solo").using;
  expect(holder.title).toBe("a visit from the Chat page");

  const ask = () => d.api("POST", "/api/board-browsers/solo/sign-in-pause", { token, site: "shop.example", waitMs: 0 });
  expect((await ask()).data.state).toBe("waiting");
  const t = await until(async () => { const l = await line(); return l.signInPause && l; }, 10_000, "the sign-in on its line");
  expect(t.signInPause).toMatchObject({ browser: "solo" });
  expect((await user("POST", "/api/board-browsers/solo/sign-in-pause/done", { slug: "two", ticket: t.chat })).status).toBe(200);
  expect((await ask()).data.state).toBe("done");
  await until(async () => !(await line()).signInPause, 10_000, "the line without it");

  writeFileSync(gate, "");
  const last = await until(async () => { const v = (await user("GET", chat)).data; return v.entries.at(-1)?.visited && v.entries.at(-1); }, 30_000, "the answer");
  expect(last.text).toContain("It was 52 euro.");
  // Its turn is over with it.
  expect((await d.api("GET", "/api/devices")).data.find((v: any) => v.name === "solo")?.using ?? []).toEqual([]);
}, 90_000);
