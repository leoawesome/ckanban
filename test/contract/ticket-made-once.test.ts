// Outside-in contract: a ticket the user makes in New ticket is made once, however often the page repeats it
// (contracts/api.md, "New tickets made once"). The page gives it an id (`requestId`); a try after a lost answer repeats it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Daemon } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const P = "/api/profiles/once";
const UI = { "x-ckanban-source": "ui" };

beforeAll(async () => {
  d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1" } });
  expect((await d.api("POST", "/api/profiles", { name: "Once", path: d.project })).status).toBe(201);
  writeRemoteJson(d.home, true);
}, 60_000);
afterAll(async () => { await d?.stop(); }, 30_000);

const id = () => crypto.randomUUID();
const make = (title: string, requestId: string | undefined, more = {}, headers: Record<string, string> = UI) =>
  d.api("POST", `${P}/tickets`, { title, body: "", status: "backlog", requestId, ...more }, headers);
const known = async (requestId: string) => (await d.api("GET", `${P}/new-tickets/${requestId}`));
const file = () => join(d.home, "profiles/once/new-ticket-ids.json");
const ids = () => JSON.parse(readFileSync(file(), "utf8")) as { id: string; at: string; ticket: string }[];
const count = async (title: string) => ((await d.api("GET", `${P}/tickets`)).data as { title: string }[]).filter((t) => t.title === title).length;

test("a repeated id gives the same ticket back, also with other words; another id is another ticket", async () => {
  const one = id();
  const first = await make("Buy flour", one);
  expect([first.status, first.data.sentBefore]).toEqual([201, undefined]);
  const again = await make("Buy flour", one);
  expect([again.status, again.data.id, again.data.sentBefore]).toEqual([200, first.data.id, ids()[0].at]);
  const changed = await make("Buy sugar", one);
  expect([changed.data.id, changed.data.title]).toEqual([first.data.id, "Buy flour"]);
  expect([await count("Buy flour"), await count("Buy sugar")]).toEqual([1, 0]);
  await make("Buy flour", id());
  expect(await count("Buy flour")).toBe(2);
  // Ids and times only, never the words.
  expect(ids()[0]).toEqual({ id: one, at: expect.any(String), ticket: first.data.id });
}, 60_000);

test("the same id twice at once: the second waits and gets the same ticket", async () => {
  const one = id();
  const got = await Promise.all([1, 2, 3].map(() => make("At once", one)));
  expect(got.map((r) => r.status).sort()).toEqual([200, 200, 201]);
  expect(new Set(got.map((r) => r.data.id)).size).toBe(1);
  expect(await count("At once")).toBe(1);
}, 60_000);

test("a ticket from a link or a picture is made once too", async () => {
  const link = id(), picture = id();
  const url = "https://example.com/a";
  const up = await (await fetch(`${d.url}/api/attachments`, { method: "POST", body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), headers: { "content-type": "image/png" } })).json() as { url: string };
  for (let i = 0; i < 2; i++) {
    expect((await make("example.com link", link, { body: url, fromLink: url })).status).toBe(i ? 200 : 201);
    expect((await make("", picture, { body: `![image](${up.url})`, fromPicture: true })).status).toBe(i ? 200 : 201);
  }
  expect(ids().filter((x) => x.id === link || x.id === picture)).toHaveLength(2);
}, 60_000);

test("a refused ticket leaves its id free, and the read tells which ids made one", async () => {
  const one = id();
  expect((await make("", one)).status).toBe(400);
  expect(await known(one)).toMatchObject({ status: 200, data: { made: false } });
  const t = (await make("Named now", one)).data.id;
  expect(await known(one.toUpperCase())).toMatchObject({ status: 200, data: { made: true, ticket: t } });
  expect((await known("nonsense")).status).toBe(400);
  expect((await d.api("GET", `/api/profiles/nowhere/new-tickets/${one}`)).status).toBe(404);
}, 60_000);

test("deleted since: it says so and makes none", async () => {
  const one = id();
  const t = (await make("Short life", one)).data.id;
  expect((await phone(d, "DELETE", `${P}/tickets/${t}`, undefined, UI)).status).toBe(204);
  const again = await make("Short life", one);
  expect(again.status).toBe(410);
  expect(again.data.error).toContain("isn't on this board any more");
  expect(await known(one)).toMatchObject({ status: 200, data: { made: true, ticket: null } });
  expect(await count("Short life")).toBe(0);
}, 60_000);

test("only the user's own page: another program's id is ignored", async () => {
  const one = id();
  for (const headers of [{}, { "x-ckanban-source": "outside:claude-code" }]) expect((await make("From a program", one, {}, headers as Record<string, string>)).status).toBe(201);
  expect(await count("From a program")).toBe(2);
  expect(await known(one)).toMatchObject({ data: { made: false } });
}, 60_000);

test("a damaged file stops no ticket and is written anew; ids outlive a restart", async () => {
  writeFileSync(file(), '[{"id": "half');
  const one = id();
  const t = (await make("Before the restart", one)).data.id;
  expect(ids().map((x) => x.id)).toEqual([one]);
  d.kill();
  await d.respawn();
  const again = await make("Before the restart", one);
  expect([again.status, again.data.id]).toEqual([200, t]);
  expect(await count("Before the restart")).toBe(1);
  expect(existsSync(file())).toBe(true);
}, 90_000);
