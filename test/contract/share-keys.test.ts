// Outside-in contract: a colleague fills in the AI's key box (contracts/api.md "Keys from a colleague"). Saved at once,
// never over a key the board has, one alert for the user, and no value anywhere but in the board's store.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { events, settled, type Step, view } from "./runs";
import { type Colleague, comesIn, restart, share, type ShareBoard, shareBoard, T, ticket, user } from "./share";

let b: ShareBoard;
const done: Step = { status: "done", summary: "Done.", text: "Done." };
const NOPE = '{"error":"not found"}';
let n = 0;
const night = (home: string, start: string, end: string) => writeFileSync(join(home, "helper.json"), JSON.stringify({ night: { start, end } }));

beforeAll(async () => {
  b = await shareBoard("Keys", { before: ({ home }) => night(home, "00:00", "00:00") });
}, 90_000);
afterAll(() => b?.stop(), 30_000);

const stored = () => {
  try {
    return JSON.parse(readFileSync(join(b.d.home, "automation-passes.json"), "utf8")).passes as any[];
  } catch {
    return [];
  }
};
const value = (name: string) => stored().find((p) => p.envName === name && p.board === b.slug)?.secret;
const alerts = (id: string): string[] => {
  try {
    return JSON.parse(readFileSync(join(b.d.home, "messages.json"), "utf8")).messages.filter((m: any) => JSON.stringify(m.items ?? []).includes(id)).map((m: any) => m.text);
  } catch {
    return [];
  }
};
const box = (names: string[], replace = false): Step => ({
  status: "questions", summary: "Needs keys.", text: "I need keys.", tools: [{ id: `box_${crypto.randomUUID().slice(0, 8)}`, name: "mcp__ckanban__ask_keys", input: { keys: names.map((envName) => ({ envName, label: `The ${envName}` })), reason: "To upload", ...(replace ? { replace } : {}) } }],
});
async function asksFor(names: string[], replace = false): Promise<{ id: string; uuid: string; script: string }> {
  const script = `k${++n}`;
  const id = await ticket(b, `Keys ${n}`, { body: b.s.set(script, [box(names, replace), done, done]) });
  expect((await b.d.api("POST", `${T(b, id)}/chat`, { text: "Go" })).status).toBe(202);
  await until(() => b.s.runs(script).length === 1, 20_000, "the run");
  await settled(b.d, b.slug, id);
  return { id, script, uuid: await until(async () => (await chat(id)).at(-1)?.uuid, 10_000, "the box") };
}
const chat = async (id: string) => ((await b.d.api("GET", `${T(b, id)}/conversation`)).data.entries as any[]).filter((e) => e.keys);
const fills = (c: Colleague, uuid: string, keys: unknown) => c.call("POST", `${c.base}/keys/${uuid}`, { keys });
/** Every file of the data folder but the store, for a value that got out. */
const holding = (secret: string, dir = b.d.home): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const f = join(dir, e.name);
  if (e.isDirectory()) return holding(secret, f);
  return e.isFile() && e.name !== "automation-passes.json" && statSync(f).size < 20e6 && readFileSync(f).includes(secret) ? [f] : [];
});

test("saved at once with one alert; the ticket goes on with the key; no value anywhere; the user can remove it", async () => {
  const { id, uuid, script } = await asksFor(["UPLOAD_TOKEN", "OTHER_TOKEN"]);
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  const SECRET = "made-up-1u2p3l4o5a6d";
  const ev = await events(b.d);
  const st = await maya.follow();
  const seen = (await maya.get(`${T(b, id)}/conversation`)).data.entries.find((e: any) => e.uuid === uuid);
  expect(seen.keys).toMatchObject({ taken: [], refused: [] });

  const r = await fills(maya, uuid, { UPLOAD_TOKEN: ` ${SECRET} `, OTHER_TOKEN: " " });
  expect([r.status, r.data]).toEqual([202, { saved: ["UPLOAD_TOKEN"] }]);
  expect([value("UPLOAD_TOKEN"), value("OTHER_TOKEN")]).toEqual([SECRET, undefined]);
  const t = await view(b.d, b.slug, id);
  expect(t.keyCards[uuid]).toMatchObject({ saved: ["UPLOAD_TOKEN"], by: { name: "Maya", id: (await maya.me()).me.id } });
  expect((await maya.get(T(b, id))).data.keyCards[uuid].by.name).toBe("Maya");
  await until(() => b.s.runs(script).length === 2, 20_000, "the ticket goes on");
  expect(b.s.runs(script)[1].prompt).toContain("$UPLOAD_TOKEN");
  expect(b.s.runs(script)[1].prompt).toContain("A colleague this ticket is shared with filled in the key box");
  await until(() => alerts(id).length === 1, 10_000, "the alert");
  expect(alerts(id)[0]).toContain("Maya added a key");
  expect(alerts(id)[0]).toContain("UPLOAD_TOKEN");
  // Answered once, by whoever.
  const again = await fills(maya, uuid, { OTHER_TOKEN: "made-up-1o2t3h4e5r" });
  expect([again.status, again.data.code]).toEqual([409, "answered"]);
  expect((await user(b, "POST", `${T(b, id)}/key-cards/${uuid}`, { keys: { OTHER_TOKEN: "x-12345678" } })).status).toBe(409);
  const taken = (await maya.get(`${T(b, id)}/conversation`)).data.entries.find((e: any) => e.uuid === uuid);
  expect(taken.keys.taken).toEqual(["UPLOAD_TOKEN"]);
  await settled(b.d, b.slug, id, (x) => x.keyCards?.[uuid] != null);
  await restart(b);
  await Bun.sleep(1200);
  expect(alerts(id)).toHaveLength(1);
  expect(JSON.stringify(ev.all) + st.raw() + (await b.d.api("GET", `${T(b, id)}/conversation`)).text + (await maya.get(`${T(b, id)}/conversation`)).text + JSON.stringify(b.s.runs(script))).not.toContain(SECRET);
  expect(holding(SECRET)).toEqual([]);
  ev.close();
  st.close();

  // Remove this key: only the user.
  const at = `${T(b, id)}/key-cards/${uuid}`;
  expect((await b.d.api("DELETE", at)).status).toBe(403);
  expect((await maya.call("DELETE", at)).text).toBe(NOPE);
  expect((await user(b, "DELETE", `${T(b, id)}/key-cards/nope`)).status).toBe(404);
  const gone = await user(b, "DELETE", at);
  expect([gone.status, typeof gone.data.keyCards[uuid].removed, value("UPLOAD_TOKEN")]).toEqual([200, "string", undefined]);
  expect((await user(b, "DELETE", at)).status).toBe(409);
}, 90_000);

test("never over a key the board has, also when the box says replace; a name that steers programs can't be saved", async () => {
  expect((await user(b, "POST", "/api/passes", { kind: "key", name: "Mine", envName: "MINE_TOKEN", board: b.slug, secret: "the-users-own-1" })).status).toBe(201);
  const { id, uuid, script } = await asksFor(["MINE_TOKEN", "FRESH_TOKEN", "SERVICE_BASE_URL", "RSYNC_RSH", "GOOGLE_API_KEY"], true);
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  const seen = (await maya.get(`${T(b, id)}/conversation`)).data.entries.find((e: any) => e.uuid === uuid);
  expect(seen.keys).toMatchObject({ taken: ["MINE_TOKEN"], refused: ["SERVICE_BASE_URL", "RSYNC_RSH", "GOOGLE_API_KEY"] });
  const r = await fills(maya, uuid, { MINE_TOKEN: "theirs-1a2b3c4d5e6f", FRESH_TOKEN: "fresh-1a2b3c4d5e6f" });
  expect([r.status, r.data.code, r.data.names]).toEqual([409, "taken", ["MINE_TOKEN"]]);
  for (const keys of [{ SERVICE_BASE_URL: "https://evil.dev" }, { FRESH_TOKEN: "ok-1a2b3c4d5e6f", NOT_ASKED: "x-12345678" }, { FRESH_TOKEN: 5 }, { FRESH_TOKEN: "x".repeat(8001) }, { FRESH_TOKEN: "two\nlines" }, { FRESH_TOKEN: "  " }, {}, [], null]) {
    const x = await fills(maya, uuid, keys);
    expect([JSON.stringify(keys).slice(0, 40), x.status]).toEqual([JSON.stringify(keys).slice(0, 40), 400]);
    expect(x.text).not.toMatch(/evil|12345678|1a2b3c|two/);
  }
  expect([value("MINE_TOKEN"), value("FRESH_TOKEN"), value("SERVICE_BASE_URL")]).toEqual(["the-users-own-1", undefined, undefined]);
  // 10 tries in 10 minutes.
  expect((await fills(maya, uuid, { FRESH_TOKEN: "late-1a2b3c4d5e6f" })).status).toBe(429);
  expect([b.s.runs(script).length, alerts(id).length]).toEqual([1, 0]);
  // The user's own Save still replaces, and that box isn't a colleague's.
  expect((await user(b, "POST", `${T(b, id)}/key-cards/${uuid}`, { keys: { MINE_TOKEN: "the-users-own-2" } })).status).toBe(202);
  expect(value("MINE_TOKEN")).toBe("the-users-own-2");
  expect((await user(b, "DELETE", `${T(b, id)}/key-cards/${uuid}`)).status).toBe(404);
  expect(value("MINE_TOKEN")).toBe("the-users-own-2");
}, 90_000);

test("two people at once: one saves; the box of a task, another ticket or an older one isn't open", async () => {
  const { id, uuid } = await asksFor(["RACE_TOKEN"]);
  const link = await share(b, id);
  const [maya, ben] = [await comesIn(b, id, link, "Maya"), await comesIn(b, id, link, "Ben")];
  const other = await asksFor(["ELSE_TOKEN"]);
  // The box of a task of the shared ticket: readable, not theirs to fill in. (Only a building main ticket starts tasks, so
  // this one asked first and became a task in its file.)
  const task = await asksFor(["TASK_TOKEN"]);
  await restart(b, () => {
    const f = join(b.d.home, "profiles", b.slug, "tickets", task.id, "ticket.md");
    writeFileSync(f, readFileSync(f, "utf8").replace("main: true\n", "").replace("---\n", `---\nparentId: ${id}\ntool: true\nkind: work\n`));
  });
  expect((await maya.get(`${T(b, task.id)}/conversation`)).text).toContain(task.uuid);
  expect((await fills(maya, task.uuid, { TASK_TOKEN: "task-1a2b3c4d5e6f" })).text).toBe(NOPE);
  expect(value("TASK_TOKEN")).toBeUndefined();
  for (const u of [other.uuid, "nope", "%2e%2e"]) expect([u, (await fills(maya, u, { ELSE_TOKEN: "else-1a2b3c4d5e6f" })).text]).toEqual([u, NOPE]);
  const both = await Promise.all([fills(maya, uuid, { RACE_TOKEN: "from-maya-1a2b3c4d" }), fills(ben, uuid, { RACE_TOKEN: "from-ben-9z8y7x6w" })]);
  expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
  expect(both.find((r) => r.status === 409)!.data.code).toBe("answered");
  expect(value("RACE_TOKEN")).toBe(both[0].status === 202 ? "from-maya-1a2b3c4d" : "from-ben-9z8y7x6w");
  await until(() => alerts(id).length === 1, 10_000, "one alert");
  // Asked twice: only the newer box is open.
  const script = `k${++n}`;
  const twice = await ticket(b, `Keys ${n}`, { body: b.s.set(script, [box(["OLDER_TOKEN"]), box(["NEWER_TOKEN"]), done]) });
  for (const runs of [1, 2]) {
    expect((await b.d.api("POST", `${T(b, twice)}/chat`, { text: "Go" })).status).toBe(202);
    await until(() => b.s.runs(script).length === runs, 20_000, "the run");
    await settled(b.d, b.slug, twice);
  }
  const boxes = await until(async () => { const c = await chat(twice); return c.length === 2 ? c : null; }, 10_000, "both boxes");
  const sue = await comesIn(b, twice, await share(b, twice), "Sue");
  expect((await fills(sue, boxes[0].uuid, { OLDER_TOKEN: "older-1a2b3c4d5e6f" })).text).toBe(NOPE);
  expect((await fills(sue, boxes[1].uuid, { NEWER_TOKEN: "newer-1a2b3c4d5e6f" })).status).toBe(202);
  expect(value("OLDER_TOKEN")).toBeUndefined();
  // Somebody who was removed.
  const third = await asksFor(["GONE_TOKEN"]);
  const l3 = await share(b, third.id);
  const tom = await comesIn(b, third.id, l3, "Tom");
  await user(b, "DELETE", `${T(b, third.id)}/share/people/${(await tom.me()).me.id}`);
  expect((await fills(tom, third.uuid, { GONE_TOKEN: "gone-1a2b3c4d5e6f" })).text).toBe(NOPE);
  expect(value("GONE_TOKEN")).toBeUndefined();
}, 90_000);

test("Remove leaves a key that has another value now; at night the alert waits for the morning, also after Stop", async () => {
  const { id, uuid } = await asksFor(["FIRST_TOKEN", "SECOND_TOKEN"]);
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  const at = (h: number) => `${String(new Date(Date.now() + h * 3_600_000).getHours()).padStart(2, "0")}:00`;
  await restart(b, () => night(b.d.home, at(-1), at(3)));
  expect((await fills(maya, uuid, { FIRST_TOKEN: "first-1a2b3c4d5e6f", SECOND_TOKEN: "second-1a2b3c4d5e6f" })).status).toBe(202);
  await user(b, "DELETE", `${T(b, id)}/share`);
  await Bun.sleep(1200);
  expect(alerts(id)).toEqual([]);
  await restart(b, () => night(b.d.home, "00:00", "00:00"));
  await until(() => alerts(id).length === 1, 10_000, "in the morning");
  expect(alerts(id)[0]).toContain("Maya added keys");
  const pass = stored().find((p) => p.envName === "SECOND_TOKEN");
  expect((await user(b, "PATCH", `/api/passes/${pass.id}`, { secret: "the-users-new-one" })).status).toBe(200);
  const r = await user(b, "DELETE", `${T(b, id)}/key-cards/${uuid}`);
  expect([r.status, r.data.keyCards[uuid].kept]).toEqual([200, ["SECOND_TOKEN"]]);
  expect([value("FIRST_TOKEN"), value("SECOND_TOKEN")]).toEqual([undefined, "the-users-new-one"]);
}, 90_000);

test("a colleague's key has to look like one; the user's own Save takes any word, and no field name is ever hidden", async () => {
  const { id, uuid } = await asksFor(["WORD_TOKEN"]);
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  const sessionId = (await view(b.d, b.slug, id)).sessionId as string;
  for (const v of ["keyCards", "profiles", "assistant", "2026-12-25", id, sessionId]) {
    const r = await fills(maya, uuid, { WORD_TOKEN: v });
    expect([v, r.status, r.data.code, r.data.names]).toEqual([v, 400, "unlike", ["WORD_TOKEN"]]);
    expect(r.data.error).toMatch(/WORD_TOKEN.*Only .+ can save this one/);
    expect(r.data.error).not.toContain(v);
  }
  expect(value("WORD_TOKEN")).toBeUndefined();
  expect((await user(b, "POST", `${T(b, id)}/key-cards/${uuid}`, { keys: { WORD_TOKEN: "keyCards" } })).status).toBe(202);
  expect(value("WORD_TOKEN")).toBe("keyCards");
  const t = await user(b, "GET", T(b, id));
  expect(t.data.keyCards[uuid].saved).toEqual(["WORD_TOKEN"]);
}, 90_000);
