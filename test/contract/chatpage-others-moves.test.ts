/** Tickets no chat handed out, while things around them change: another chat takes one up, another main teammate, the page off and on, a new board, a deleted home. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { defaultId, fixtureBot } from "./huddle-bots";
import { T, asks, blocked, done, form, type Kit, quiet, start } from "./others-chat";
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

test("a chat that takes it up hears of its next question, which stands with the one who works on it; nobody gets the old one again", async () => {
  const lamps = await k.make("two", "Lamps", [form("Which lamp?"), done]);
  await k.told(1, lamps);
  // The stand-in's question stays open; the message starts a run that asks another.
  k.s.set("lamps", [form("Which bulb?"), done]);
  await k.say("Moss, look after the lamps", [{ method: "POST", path: `${T("two")}/${lamps}/chat`, body: { text: "How far are you?" } }], moss);
  const [own] = await k.say("Moss, start the ferns", [{ method: "POST", path: T("one"), body: { title: "Ferns", body: k.s.set("ferns", [form("Which pot?")]), status: "ready", mode: "auto" } }], moss);
  await Promise.all([k.told(1, lamps, moss), k.told(1, own!.data.id, moss)]);
  await quiet();
  // The default teammate works on both.
  expect(k.news(lamps, moss)).toEqual([["asking", "Lamps", "Which bulb?"]]);
  expect(k.news(own!.data.id, moss)).toEqual([["asking", "Ferns", "Which pot?"]]);
  expect(k.news(lamps)).toEqual([["asks", "Lamps", "Which lamp?"], ["asks", "Lamps", "Which bulb?"]]);
  expect(k.news(own!.data.id)).toEqual([["asks", "Ferns", "Which pot?"]]);
  expect(k.others().boards.two[lamps]).toBeUndefined();
}, 90_000);

test("another main teammate gets what is stuck from now on, and none of the old; a question stays with the one who works on it", async () => {
  const mats = await k.make("one", "Mats", [form("Which mat?")]);
  await k.told(1, mats);
  expect((await k.d.api("PATCH", "/api/chat-page", { main: moss })).status).toBe(200);
  const [tiles, rugs] = await Promise.all([k.make("one", "Tiles", [blocked]), k.make("one", "Rugs", [form("Which rug?")])]);
  await Promise.all([k.told(1, tiles, moss), k.told(1, rugs)]);
  await quiet();
  expect(k.news(mats, moss)).toEqual([]);
  expect(k.news(tiles)).toEqual([]);
  expect(k.news(tiles, moss)).toEqual([["stuck", "Tiles", "The oven key is missing."]]);
  expect(k.news(rugs, moss)).toEqual([]);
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
  await k.told(1, hats);
  await quiet();
  expect(k.news(jars)).toEqual([]);
  await user("one", jars, "The tall one");
  await k.told(1, jars);
  expect(k.news(jars)).toEqual([["asks", "Jars", "Which lid?"]]);
}, 90_000);

test("the chats' home board is deleted: what its chats were told isn't told again in the new home's main chat", async () => {
  const [bags] = await k.say("Moss, start the bags", [{ method: "POST", path: T("two"), body: { title: "Bags", body: k.s.set("bags", [form("Which bag?"), form("Which string?")]), status: "ready", mode: "auto" } }], moss);
  const id = bags!.data.id;
  // Nobody's, on a board that stays: its line goes with the home, so no chat is named for it any more.
  const mugs = await k.make("two", "Mugs", [form("Which mug?")]);
  await Promise.all([k.told(1, id, moss), k.told(1, mugs)]);
  await until(() => k.others().boards.two[mugs]?.in === defaultId, 5_000, "where the mugs ask");
  for (const t of (await k.d.api("GET", T("one"))).data) if (t.running) await k.d.api("POST", `${T("one")}/${t.id}/stop`, {});
  expect((await asUser(k.d.url, "DELETE", "/api/profiles/one", {})).status).toBeLessThan(300);
  await until(() => k.others()?.boards.two?.[id], 10_000, "the ticket as nobody's");
  await quiet();
  const home = (await asUser(k.d.url, "GET", "/api/chat-page")).data.home;
  expect(home).not.toBe("one");
  expect(k.others().boards.one).toBeUndefined();
  expect(k.others().boards.two[mugs]).toEqual({ state: expect.stringContaining("form:") });
  expect([k.news(undefined, moss, home), k.news(undefined, defaultId, home)]).toEqual([[], []]);
  await user("two", id, "The paper one");
  await k.told(1, id, defaultId, home);
  expect(k.news(undefined, defaultId, home)).toEqual([["asks", "Bags", "Which string?"]]);
}, 90_000);
