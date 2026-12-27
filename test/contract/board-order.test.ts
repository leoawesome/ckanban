// Outside-in contract: the user's own order of the boards (PUT /api/profiles, board-order.json). See contracts/api.md.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Daemon } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { schemaProblems } from "./schema";

let d: Daemon;
const make = async (name: string) => {
  const path = join(d.project, name);
  mkdirSync(path, { recursive: true });
  const r = await d.api("POST", "/api/profiles", { name, path });
  expect(r.status, r.text).toBe(201);
};
const list = async () => (await d.api("GET", "/api/profiles")).data as { slug: string; lessUsed?: boolean }[];
const slugs = async () => (await list()).map((p) => p.slug).join(" ");
const low = async () => (await list()).filter((p) => p.lessUsed).map((p) => p.slug).join(" ");
const put = (body: unknown, headers?: Record<string, string>) => d.api("PUT", "/api/profiles", body, headers);
const file = () => join(d.home, "board-order.json");

beforeAll(async () => {
  d = await startDaemon();
  for (const n of ["ant", "bee", "cat", "dog"]) await make(n);
}, 60_000);
afterAll(async () => { await d?.stop(); }, 30_000);

test("boards that were never moved are listed by the date they were made, and nothing is saved", async () => {
  expect(await slugs()).toBe("ant bee cat dog");
  expect(existsSync(file())).toBe(false);
});

test("one call saves the whole order; every list of boards follows, the AI tools' one too", async () => {
  const r = await put({ order: ["dog", "ant", "bee", "cat"], board: "dog" });
  expect(r).toMatchObject({ status: 200, data: { order: ["dog", "ant", "bee", "cat"] } });
  expect(await slugs()).toBe("dog ant bee cat");
  expect(schemaProblems("board-order.schema.json", JSON.parse(readFileSync(file(), "utf8")), "board-order.json")).toEqual([]);
  expect(((await d.api("GET", "/api/routines?kind=schedules")).data.boards as any[]).map((b) => b.slug).join(" ")).toBe("dog ant bee cat");
  expect(((await d.api("GET", "/api/dreaming")).data.settings.boards as any[]).map((b) => b.slug).join(" ")).toBe("dog ant bee cat");
});

test("the order and the Less used change go together, and a failed save changes neither", async () => {
  expect((await put({ order: ["dog", "bee", "cat", "ant"], board: "ant", lessUsed: true })).status).toBe(200);
  expect([await slugs(), await low()]).toEqual(["dog bee cat ant", "ant"]);
  // The file can't be replaced: a folder stands in its place.
  const before = readFileSync(file(), "utf8");
  rmSync(file());
  mkdirSync(join(file(), "x"), { recursive: true });
  expect((await put({ order: ["cat", "dog", "ant", "bee"], board: "bee", lessUsed: true })).status).toBe(500);
  expect((await put({ order: ["ant", "cat", "dog", "bee"], board: "ant", lessUsed: false })).status).toBe(500);
  expect(await low()).toBe("ant");
  rmSync(file(), { recursive: true });
  await Bun.write(file(), before);
  expect(await slugs()).toBe("dog bee cat ant");
  expect((await put({ order: ["ant", "dog", "bee", "cat"], board: "ant", lessUsed: false })).status).toBe(200);
  expect([await slugs(), await low()]).toEqual(["ant dog bee cat", ""]);
});

test("a new board goes last, also one with a deleted board's name; one made or deleted during a drag is kept or left out", async () => {
  await make("eel");
  expect(await slugs()).toBe("ant dog bee cat eel");
  // This page heard neither of eel nor that bee went.
  expect((await d.api("DELETE", "/api/profiles/bee")).status).toBe(204);
  expect((await put({ order: ["ant", "dog", "cat", "bee"], board: "bee", lessUsed: true })).status).toBe(200);
  expect(await slugs()).toBe("ant dog cat eel");
  expect((await put({ order: ["cat", "ant", "bee", "dog"], board: "cat" })).status).toBe(200);
  expect(await slugs()).toBe("cat ant dog eel");
  expect((await d.api("DELETE", "/api/profiles/cat")).status).toBe(204);
  await make("cat");
  expect(await slugs()).toBe("ant dog eel cat");
}, 30_000);

test("two devices that move different boards from the same order: both moves stay", async () => {
  expect((await put({ order: ["dog", "ant", "eel", "cat"], board: "dog" })).status).toBe(200);
  expect((await put({ order: ["cat", "ant", "dog", "eel"], board: "cat" })).status).toBe(200);
  expect(await slugs()).toBe("dog cat ant eel");
  expect((await put({ order: ["ant", "dog", "eel", "cat"], board: "ant" })).status).toBe(200);
  expect((await put({ order: ["ant", "dog", "eel", "cat"], board: "cat" })).status).toBe(200);
  expect(await slugs()).toBe("ant dog eel cat");
});

test("the Chat page's home stays when boards are moved, also one that was never picked", async () => {
  const home = async () => (await d.api("GET", "/api/chat-page")).data.home;
  const was = await home();
  expect(was).toBeTruthy();
  for (const s of ["cat", "eel", "dog"]) {
    expect((await put({ order: [s, ...["ant", "dog", "eel", "cat"].filter((x) => x !== s)], board: s })).status).toBe(200);
    expect(await home()).toEqual(was);
  }
  await put({ order: ["ant", "dog", "eel", "cat"], board: "ant" });
  await put({ order: ["ant", "dog", "eel", "cat"], board: "eel" });
  await put({ order: ["ant", "dog", "eel", "cat"], board: "cat" });
  expect(await slugs()).toBe("ant dog eel cat");
});

test("a damaged file reads as no order, and what isn't an order is refused", async () => {
  await Bun.write(file(), "{ not json");
  expect(await slugs()).toBe("ant dog eel cat");
  for (const bad of [{}, { order: ["ant"] }, { order: ["ant"], board: "cat" }, { order: "ant" }, { order: [1] }, { order: [""] }, { order: ["ant"], lessUsed: true }, { order: ["ant"], board: "ant", lessUsed: "yes" }]) {
    expect((await put(bad)).status, JSON.stringify(bad)).toBe(400);
  }
  expect((await put({ order: ["cat"], board: "cat" }, { "x-ckanban-run": "ant/t_20260101_none" })).status).toBe(403);
  expect(readFileSync(file(), "utf8")).toBe("{ not json");
});
