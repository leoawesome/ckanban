/** Tickets no chat handed out, while things around them change: another chat takes one up, another main teammate, the page off and on, a new board, a deleted home. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { defaultId, fixtureBot } from "./huddle-bots";
import { T, asks, done, form, type Kit, quiet, start } from "./others-chat";
import { asUser } from "./user-browser";

let k: Kit;
let moss: string;
beforeAll(async () => {
  k = await start("others-moves");
  moss = fixtureBot(k.d, "moss", { provider: "claude" });
  await until(() => k.others()?.boards?.two, 20_000, "the first look");
}, 60_000);
afterAll(() => k?.stop(), 30_000);
const user = (board: string, id: string, text: string) => asUser(k.d.url, "POST", `${T(board)}/${id}/chat`, { text, typed: true });

test("a chat that takes it up gets its next news, and nobody the old question again; a chat's own ticket is told there only", async () => {
  const lamps = await k.make("two", "Lamps", [form("Which lamp?"), done]);
  await k.told(1, lamps);
  // The stand-in's question stays open; the message starts a run that asks another.
  k.s.set("lamps", [form("Which bulb?"), done]);
  await k.say("Moss, look after the lamps", [{ method: "POST", path: `${T("two")}/${lamps}/chat`, body: { text: "How far are you?" } }], moss);
  const [own] = await k.say("Moss, start the ferns", [{ method: "POST", path: T("one"), body: { title: "Ferns", body: k.s.set("ferns", [form("Which pot?")]), status: "ready", mode: "auto" } }], moss);
  await Promise.all([k.told(1, lamps, moss), k.told(1, own!.data.id, moss)]);
  await quiet();
  expect(k.news(lamps, moss)).toEqual([["asks", "Lamps", "Which bulb?"]]);
  expect(k.news(own!.data.id, moss)).toEqual([["asks", "Ferns", "Which pot?"]]);
  expect(k.news()).toEqual([["asks", "Lamps", "Which lamp?"]]);
  expect(k.others().boards.two[lamps]).toBeUndefined();
}, 90_000);

test("another main teammate gets the new lines, and none of the old", async () => {
  const mats = await k.make("one", "Mats", [form("Which mat?")]);
  await k.told(1, mats);
  expect((await k.d.api("PATCH", "/api/chat-page", { main: moss })).status).toBe(200);
  const tiles = await k.make("one", "Tiles", [form("Which tile?")]);
  await k.told(1, tiles, moss);
  await quiet();
  expect(k.news(mats, moss)).toEqual([]);
  expect(k.news(tiles)).toEqual([]);
  expect(k.news(tiles, moss)).toHaveLength(1);
}, 60_000);

test("off and on again: what asked meanwhile stays untold, its next question is told; so on a new board", async () => {
  await k.d.api("PATCH", "/api/chat-page", { on: false });
  expect(k.others()).toBeNull();
  const jars = await k.make("one", "Jars", [form("Which jar?"), form("Which lid?")]);
  await asks(k, "one", jars);
  await k.d.api("PATCH", "/api/chat-page", { on: true });
  const path = join(k.d.home, "..", `three-${Date.now()}`);
  mkdirSync(path, { recursive: true });
  const board = await asUser(k.d.url, "POST", "/api/profiles", { name: "THREE", path, workspace: "folder" });
  expect(board.status, board.text).toBe(201);
  const slug = board.data.slug;
  // What asks before the new board had its first look counts as told.
  await until(() => k.others()?.boards[slug], 10_000, "the first look at the new board");
  const hats = await k.make(slug, "Hats", [form("Which hat?")]);
  await k.told(1, hats, moss);
  await quiet();
  expect(k.news(jars, moss)).toEqual([]);
  await user("one", jars, "The tall one");
  await k.told(1, jars, moss);
  expect(k.news(jars, moss)).toEqual([["asks", "Jars", "Which lid?"]]);
}, 90_000);

test("the chats' home board is deleted: what its chats were told isn't told again in the new home's main chat", async () => {
  const [bags] = await k.say("Moss, start the bags", [{ method: "POST", path: T("two"), body: { title: "Bags", body: k.s.set("bags", [form("Which bag?"), form("Which string?")]), status: "ready", mode: "auto" } }], moss);
  const id = bags!.data.id;
  await k.told(1, id, moss);
  for (const t of (await k.d.api("GET", T("one"))).data) if (t.running) await k.d.api("POST", `${T("one")}/${t.id}/stop`, {});
  expect((await asUser(k.d.url, "DELETE", "/api/profiles/one", {})).status).toBeLessThan(300);
  await until(() => k.others()?.boards.two?.[id], 10_000, "the ticket as nobody's");
  await quiet();
  const home = (await asUser(k.d.url, "GET", "/api/chat-page")).data.home;
  expect(home).not.toBe("one");
  expect(k.others().boards.one).toBeUndefined();
  expect(k.news(undefined, moss, home)).toEqual([]);
  await user("two", id, "The paper one");
  await k.told(1, id, moss, home);
  expect(k.news(undefined, moss, home)).toEqual([["asks", "Bags", "Which string?"]]);
}, 90_000);
