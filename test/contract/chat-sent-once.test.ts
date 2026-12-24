// Outside-in contract: a message the user sends goes in once, however often the page repeats it (contracts/api.md,
// "Messages sent once"). The page gives each message an id (`requestId`); a Retry after a lost answer repeats it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const dir = mkdtempSync(join(tmpdir(), "ck-contract-once-"));
/** Every message the fake Claude read. */
const HEARD = join(dir, "heard.jsonl");
const P = "/api/profiles/once";
const UI = { "x-ckanban-source": "ui" };

beforeAll(async () => {
  d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1", FAKE_HEARD_FILE: HEARD } });
  expect((await d.api("POST", "/api/profiles", { name: "Once", path: d.project })).status).toBe(201);
  writeRemoteJson(d.home, true);
}, 60_000);
afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const newTicket = async (title: string) => (await d.api("POST", `${P}/tickets`, { title, body: "", status: "review" })).data.id as string;
const id = () => crypto.randomUUID();
const send = (t: string, text: string, requestId: string | undefined, headers: Record<string, string> = UI, more = {}) =>
  d.api("POST", `${P}/tickets/${t}/chat`, { text, requestId, typed: true, ...more }, headers);
const idsFile = (t: string) => join(d.home, "profiles/once/tickets", t, "sent-ids.json");
const ids = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { id: string; at: string; guestTurn?: string }[];
const quiet = (path: string) => until(async () => {
  const t = (await d.api("GET", path)).data;
  return t.sessionId && !t.running && !(t.queued ?? []).length && !t.waiting ? t : null;
}, 30_000, `${path} to be quiet`);
/** How often the AI got `text` (each test has its own words), once nothing works any more. */
const times = async (path: string, text: string) => {
  const got = () => (existsSync(HEARD) ? readFileSync(HEARD, "utf8") : "").split(text).length - 1;
  await until(got, 30_000, `"${text}" to reach the AI`);
  await quiet(path);
  return got();
};
const at = (t: string) => `${P}/tickets/${t}`;

test("a repeated id goes in once, one after the other and both at once; another id is another message", async () => {
  const t = await newTicket("Repeat");
  const one = id(), two = id();
  const first = await send(t, "Paint it blue", one);
  expect([first.status, first.data.sentBefore]).toEqual([202, undefined]);
  const again = await send(t, "Paint it blue", one);
  // The mark of a repeat: when the message went in.
  expect([again.status, again.data.id, again.data.sentBefore]).toEqual([202, t, ids(idsFile(t))[0].at]);
  expect(await times(at(t), "Paint it blue")).toBe(1);

  expect((await Promise.all([send(t, "Both at once", two), send(t, "Both at once", two)])).map((r) => r.status)).toEqual([202, 202]);
  expect(await times(at(t), "Both at once")).toBe(1);

  await send(t, "Twice on purpose", id());
  await quiet(at(t));
  await send(t, "Twice on purpose", id());
  expect(await times(at(t), "Twice on purpose")).toBe(2);
  expect(ids(idsFile(t)).map((x) => x.id).slice(0, 2)).toEqual([one, two]);
  expect(readFileSync(idsFile(t), "utf8")).not.toContain("blue");
}, 120_000);

test("a refused message leaves its id free, so the same id goes in afterwards", async () => {
  const t = await newTicket("Refused");
  const one = id();
  expect((await send(t, "Ask somebody", one, UI, { mentions: [{ handle: "nobody", id: "gone" }] })).status).toBe(409);
  expect(existsSync(idsFile(t))).toBe(false);
  expect((await send(t, "Ask somebody", one)).status).toBe(202);
  expect(await times(at(t), "Ask somebody")).toBe(1);
}, 60_000);

test("a visitor is called once, and the repeat names the same visit", async () => {
  const t = await newTicket("Visitor");
  const one = id();
  const [a, b] = await Promise.all([send(t, "@codex have a look", one), send(t, "@codex have a look", one)]);
  expect([a.status, b.status]).toEqual([202, 202]);
  expect(a.data.guestTurn).toMatch(/^g_/);
  expect(b.data.guestTurn).toBe(a.data.guestTurn);
  expect([a, b].filter((r) => r.data.sentBefore)).toHaveLength(1);
  expect((await d.api("GET", `${at(t)}/guests`)).data.turns).toHaveLength(1);
}, 60_000);

test("only the user's own page: another program's id is no reason to drop its message", async () => {
  const t = await newTicket("Outside");
  const one = id();
  for (const headers of [{}, { "x-ckanban-source": "outside:claude-code" }]) {
    expect((await send(t, "From a program", one, headers as Record<string, string>)).status).toBe(202);
    await quiet(at(t));
  }
  expect(await times(at(t), "From a program")).toBe(2);
  expect(existsSync(idsFile(t))).toBe(false);
}, 60_000);

test("a damaged file stops no message and is written anew", async () => {
  const t = await newTicket("Damaged");
  writeFileSync(idsFile(t), '[{"id": "half');
  const one = id();
  await send(t, "Still goes in", one);
  await send(t, "Still goes in", one);
  expect(await times(at(t), "Still goes in")).toBe(1);
  expect(ids(idsFile(t)).map((x) => x.id)).toEqual([one]);
}, 60_000);

test("after a board restart a repeated message still goes in once, on a ticket and in a quick chat", async () => {
  const t = await newTicket("Restart");
  const user = (path: string, body: object) => phone(d, "POST", path, body, UI);
  const chat = (await user(`${P}/chats`, { text: "Hello there" })).data.id as string;
  const c = `${P}/chats/${chat}`;
  await quiet(c);
  const one = id(), two = id(), three = id();
  expect((await send(t, "Before the restart", one)).status).toBe(202);
  expect((await user(`${c}/messages`, { text: "Asked before", requestId: two })).status).toBe(200);
  expect((await Promise.all([1, 2].map(() => user(`${c}/messages`, { text: "Asked at once", requestId: three })))).map((r) => r.status)).toEqual([200, 200]);
  await Promise.all([quiet(at(t)), quiet(c)]);
  d.kill();
  await d.respawn();
  expect((await send(t, "Before the restart", one)).status).toBe(202);
  const again = await user(`${c}/messages`, { text: "Asked before", requestId: two });
  expect([again.status, again.data.id, again.data.sentBefore]).toEqual([200, chat, ids(join(d.home, "profiles/once/chats", `${chat}.sent-ids.json`))[0].at]);
  expect(await times(at(t), "Before the restart")).toBe(1);
  expect(await times(c, "Asked before")).toBe(1);
  expect(await times(c, "Asked at once")).toBe(1);
  // Deleting the chat takes its ids along.
  const file = join(d.home, "profiles/once/chats", `${chat}.sent-ids.json`);
  expect(ids(file).map((x) => x.id)).toEqual([two, three]);
  expect((await phone(d, "DELETE", c, undefined, UI)).status).toBe(204);
  expect(existsSync(file)).toBe(false);
}, 120_000);
