// The browser's edit preconditions, exercised only against a disposable daemon and home.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { type Daemon } from "./daemon";

let d: Daemon;
const ui = { "x-ckanban-source": "ui" };
const board = "/api/profiles/sample";
const presets = board + "/huddle-presets";
const row = async (name: string) => (await d.api("GET", board + "/teammates")).data.teammates.find((m: any) => m.name === name);
const add = async (name: string, scope = "board", prompt = "First") => {
  expect((await d.api("POST", presets, { name, scope, prompt, provider: "claude" })).status).toBe(201);
};
beforeAll(async () => {
  d = await startDaemon();
  for (const name of ["Sample", "Other"]) {
    const path = join(d.project, name.toLowerCase());
    mkdirSync(path);
    expect((await d.api("POST", "/api/profiles", { name, path })).status).toBe(201);
  }
}, 60000);
afterAll(async () => { await d?.stop(); }, 30_000);

test("old browser tabs cannot rename, update, change or clear a face", async () => {
  await add("oldtab");
  const url = presets + "/oldtab";
  const statuses = [];
  statuses.push((await d.api("PUT", url, { prompt: "stale", scope: "board" }, ui)).status);
  statuses.push((await d.api("POST", url + "/rename", { name: "wrong", scope: "board" }, ui)).status);
  statuses.push((await d.api("PUT", "/api/avatars/oldtab", { animal: "fox" }, ui)).status);
  statuses.push((await d.api("DELETE", "/api/avatars/oldtab", undefined, ui)).status);
  expect(statuses).toEqual([409, 409, 409, 409]);
});

for (const change of ["replacement", "override", "base"]) test("refuse stale " + change + " for every Edit stage", async () => {
  const name = "edit-" + change;
  if (change !== "replacement") await add(name, "global");
  if (change !== "override") await add(name);
  const { editTarget } = await row(name);
  if (change === "base") {
    expect((await d.api("POST", "/api/profiles/other/huddle-presets", { name, scope: "global", prompt: "Replacement" })).status).toBe(201);
  } else await add(name, "board", "Replacement");
  const url = presets + "/" + name;
  const face = "/api/avatars/" + name + "/teammate";
  const expectedFace = (await d.api("GET", "/api/avatars")).data[name];
  expect(expectedFace).toMatchObject({ animal: expect.any(String), tile: expect.any(String) });
  const expected = { editTarget, slug: "sample", expectedFace };
  expect((await d.api("PUT", face, { ...expected, look: { animal: "fox" } }, ui)).status).toBe(409);
  expect((await d.api("PUT", face, { ...expected, look: null }, ui)).status).toBe(409);
  expect((await d.api("PUT", url, { scope: "edit-global", prompt: "wrong", editTarget }, ui)).status).toBe(409);
  expect((await d.api("POST", url + "/rename", { scope: "edit", name: "wrong", editTarget }, ui)).status).toBe(409);
  expect((await row(name)).prompt).toBe(change === "base" ? "First" : "Replacement");
  expect((await d.api("GET", "/api/avatars")).data[name]).toEqual(expectedFace);
});

test("rename receipt guards a face pick, reset and explicit promotion", async () => {
  await add("birch");
  const { editTarget } = await row("birch");
  expect(editTarget).toBeString();
  const rename = await d.api("POST", presets + "/birch/rename", { scope: "edit", name: "maple", editTarget }, ui);
  expect(rename.status).toBe(200);
  const next = rename.data.editTarget;
  expect(next).toBe((await row("maple")).editTarget);
  const url = "/api/avatars/maple/teammate";
  const expected = { slug: "sample", editTarget: next, expectedFace: null };
  expect((await d.api("PUT", url, { ...expected, look: { animal: "fox" } }, ui)).status).toBe(200);
  expect((await d.api("PUT", url, { ...expected, look: null }, ui)).status).toBe(409);
  expect((await d.api("PUT", url, { ...expected, expectedFace: { animal: "fox" }, look: null }, ui)).status).toBe(200);
  expect((await d.api("PUT", presets + "/maple", { scope: "edit-global", prompt: "Saved", editTarget: next }, ui)).status).toBe(200);
  expect(await row("maple")).toMatchObject({ prompt: "Saved", scope: "global" });
});

test("legacy clients, proposal rename and current standalone faces keep working", async () => {
  await add("proposal");
  expect((await d.api("PUT", presets + "/proposal", { scope: "board", prompt: "Legacy" })).status).toBe(200);
  expect((await d.api("POST", presets + "/proposal/rename", { scope: "board", name: "accepted", proposal: true }, ui)).status).toBe(200);
  expect((await d.api("POST", presets, { name: "accepted", prompt: "Proposal", scope: "board" }, ui)).status).toBe(201);
  expect((await d.api("PUT", "/api/avatars/accepted?faces=2", { animal: "fox" }, ui)).status).toBe(200);
  expect((await d.api("DELETE", "/api/avatars/accepted?faces=2", undefined, ui)).status).toBe(200);
});

test("a shared handle cannot transfer an edit to another board or name", async () => {
  await add("acorn", "global");
  await add("oak", "global");
  const { editTarget } = await row("acorn");
  const body = { scope: "edit-board", prompt: "Override", editTarget };
  expect((await d.api("PUT", "/api/profiles/other/huddle-presets/acorn", body, ui)).status).toBe(409);
  expect((await d.api("PUT", presets + "/oak", body, ui)).status).toBe(409);
  expect((await d.api("PUT", presets + "/acorn", body, ui)).status).toBe(200);
  expect(await row("acorn")).toMatchObject({ prompt: "Override", scope: "board", shared: true });
});

test("a proposed teammate uses its description only at creation", async () => {
  await add("meadow", "global", "Sales support for the bakery.");
  const face = (await row("meadow")).face;
  expect(face.animal).toBe("cockatoo");
  await add("meadow", "global", "Designer for the bakery.");
  expect((await row("meadow")).face).toEqual(face);
});
