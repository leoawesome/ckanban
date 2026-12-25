// Outside-in contract: what a merged pull request does to a card in Review (contracts/data-files.md, "After a merge").
// The AI's answer (closeOnMerge in its result line) decides: Done on a yes, stays on a no, one wake without an answer,
// also across a restart. A tracked enquiry with a follow-up and an open question is held, and a card whose merge was
// recorded before this rule is left alone. The stand-in `gh` says what GH_STATE says.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { parseTicketFile } from "./files";
import { startRoomDaemon } from "./huddle-bots";
import { Scripts, scriptDir, type Step, view } from "./runs";
import { schemaProblems } from "./schema";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "forms";
const P = `/api/profiles/${SLUG}/tickets`;
const OLD = "t_20261101_oldm";
let pr = 0;

const github = (state: "OPEN" | "MERGED") => writeFileSync(join(root, "gh-state"), state);
const file = (id: string) => join(d.home, "profiles", SLUG, "tickets", id, "ticket.md");
const saved = (id: string) => parseTicketFile(readFileSync(file(id), "utf8"));
const said = async (id: string) => ((await d.api("GET", `${P}/${id}/comments`)).data as any[]).map((c) => c.text as string);
const doneNotes = async (id: string) => (await said(id)).filter((t) => t.startsWith("Moved it to done"));
const BY_MERGE = "Moved it to done: its pull requests are merged and its AI said the whole job is finished with that.";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-after-merge-"));
  s = new Scripts(scriptDir(root));
  github("OPEN");
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, GH_STATE: join(root, "gh-state") }, stubs: { gh: '#!/bin/sh\ncat "$GH_STATE"\n' } });
  expect((await d.api("POST", "/api/profiles", { name: "Forms", path: d.project, workspace: "folder" })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const atRest = (id: string, name: string, n: number) => until(async () => {
  const t = await view(d, SLUG, id);
  return s.runs(name).length >= n && !t.running && t.status !== "in_progress" ? t : null;
}, 30_000, `run ${n} of ${name} at rest`);

/** A ticket in Review whose first run linked an open pull request; `steps` are its first run and the ones after it. */
async function linked(name: string, steps: Step[]): Promise<string> {
  github("OPEN");
  const [first, ...rest] = steps;
  const body = s.set(name, [{ status: "done", summary: "The work is ready.", prUrl: `https://github.com/a/b/pull/${++pr}`, ...first }, ...rest]);
  const id = (await d.api("POST", P, { title: name, body, status: "ready", mode: "auto" })).data.id;
  expect((await atRest(id, name, 1)).status).toBe("review");
  await check(id, "OPEN");
  return id;
}

async function check(id: string, state: "OPEN" | "MERGED" = "MERGED") {
  github(state);
  expect((await d.api("POST", `${P}/${id}/check-pr`, {})).data.state).toBe(state);
}

test("yes: the merge closes the card without another run, and one comment says why", async () => {
  const id = await linked("yes", [{ closeOnMerge: true }]);
  expect(saved(id).meta.closeOnMerge).toBe(true);
  await check(id);
  expect((await view(d, SLUG, id)).status).toBe("done");
  // A card in Done is not looked at any more.
  await d.api("POST", `${P}/${id}/check-pr`, {});
  expect(s.runs("yes")).toHaveLength(1);
  expect(await doneNotes(id)).toEqual([BY_MERGE]);
  expect((await said(id)).filter((t) => t === "PR merged.")).toHaveLength(1);
  const t = saved(id);
  expect(schemaProblems("ticket.schema.json", { ...t.meta, body: t.body }, id)).toEqual([]);
}, 60_000);

test("no: the card stays in Review and nobody is woken", async () => {
  const id = await linked("no", [{ closeOnMerge: false }, {}]);
  for (let i = 0; i < 3; i++) await check(id);
  expect(await view(d, SLUG, id)).toMatchObject({ status: "review", running: false });
  expect(s.runs("no")).toHaveLength(1);
  expect(await doneNotes(id)).toEqual([]);
}, 60_000);

test("a newer reply takes an old yes back", async () => {
  const id = await linked("newer", [{ closeOnMerge: true }, { closeOnMerge: false }]);
  expect((await d.api("POST", `${P}/${id}/chat`, { text: "One more thing" })).status).toBe(202);
  await atRest(id, "newer", 2);
  await check(id);
  await check(id);
  expect((await view(d, SLUG, id)).status).toBe("review");
}, 60_000);

test("a reply that keeps the card in its column (ckanban-stay) saves its answer too", async () => {
  const id = await linked("stays", [{ closeOnMerge: true }, { closeOnMerge: true, text: "I made that ticket for you. <ckanban-stay/>" }]);
  expect((await d.api("POST", `${P}/${id}/chat`, { text: "Make a ticket for the footer" })).status).toBe(202);
  await atRest(id, "stays", 2);
  expect(saved(id).meta.closeOnMerge).toBe(true);
  await check(id);
  expect((await view(d, SLUG, id)).status).toBe("done");
}, 60_000);

test("a tracked enquiry with a follow-up and an open question stays, even with a yes, until nothing holds it", async () => {
  const id = await linked("enquiry", [{ closeOnMerge: true, status: "questions", text: "The quotation is sent. **Which day suits the site visit?**" }]);
  expect((await d.api("POST", `${P}/${id}/follow-up`, { after: "2h", note: "Did the customer answer?", cancelOnReply: false })).status).toBe(201);
  expect((await d.api("PATCH", `${P}/${id}`, { tracking: true })).status).toBe(200);
  for (let i = 0; i < 3; i++) await check(id);
  expect((await view(d, SLUG, id)).status).toBe("review");
  // One hold at a time: the follow-up gone, then tracking off, the open question alone still holds it.
  expect((await d.api("DELETE", `${P}/${id}/follow-up`)).status).toBe(200);
  await check(id);
  expect((await d.api("PATCH", `${P}/${id}`, { tracking: false })).status).toBe(200);
  await check(id);
  expect((await view(d, SLUG, id)).status).toBe("review");
  expect(s.runs("enquiry")).toHaveLength(1);
  expect(await doneNotes(id)).toEqual([]);
}, 60_000);

test("no answer: the AI is woken once, also across a restart; an old merged card is left alone", async () => {
  const id = await linked("silent", [{}, {}, {}]);
  await check(id);
  await atRest(id, "silent", 2);
  expect(s.runs("silent")[1].prompt).toContain("Automatic merge check from the board");
  await check(id);
  expect(typeof saved(id).meta.mergeSeen.wokeAt).toBe("string");

  // A card merged and recorded by an earlier version: no mergeSeen, no answer.
  d.kill();
  await d.exited();
  mkdirSync(join(d.home, "profiles", SLUG, "tickets", OLD), { recursive: true });
  const from = saved(id);
  const old = { ...from.meta, id: OLD, title: "Old", sessionId: "00000000-0000-4000-8000-00000000001d", closeOnMerge: null, mergeSeen: null };
  // Front matter is YAML; JSON values are valid YAML.
  writeFileSync(file(OLD), `---\n${Object.entries(old).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n")}\n---\n${from.body}`);
  await d.respawn();

  for (let i = 0; i < 3; i++) {
    await check(id);
    await check(OLD);
  }
  expect(await view(d, SLUG, id)).toMatchObject({ status: "review", running: false });
  expect(await view(d, SLUG, OLD)).toMatchObject({ status: "review", running: false });
  expect(s.runs("silent")).toHaveLength(2);
  expect(await doneNotes(OLD)).toEqual([]);
}, 90_000);

test("the woken AI closes the card itself with a move, and its comment is the only one", async () => {
  const id = await linked("closes", [{}, { calls: [{ method: "PATCH", path: `${P}/{ticket}`, body: { status: "done" } }] }]);
  await check(id);
  await until(async () => ((await view(d, SLUG, id)).status === "done" ? true : null), 30_000, "the card in Done");
  await atRest(id, "closes", 2);
  await d.api("POST", `${P}/${id}/check-pr`, {});
  expect(s.runs("closes")).toHaveLength(2);
  expect(await doneNotes(id)).toHaveLength(1);
}, 60_000);

test("the user's own move to Done says so once", async () => {
  const id = await linked("mine", [{}]);
  expect((await d.api("PATCH", `${P}/${id}`, { status: "done" })).status).toBe(200);
  expect(await doneNotes(id)).toEqual(["Moved it to done by you."]);
}, 60_000);
