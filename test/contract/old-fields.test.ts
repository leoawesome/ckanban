// Outside-in contract: a ticket saved by an older version keeps what this version no longer writes or reads (the shape
// check, "What the last run did" and "Help me understand"): the fields `shapeCheck`, `shape`, `shapeChecks` and
// `runSteps`, and the files run-steps.json and help.json. It loads, is edited and runs, and nothing of it is lost,
// changed or acted on. See contracts/data-files.md, "Left by older versions".
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Daemon } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { type Mcp, startMcp } from "./mcp";
import { Scripts, scriptDir, settled } from "./runs";

const SLUG = "old";
const T = `/api/profiles/${SLUG}/tickets`;
const ID = "t_20261130_oldt";
const shape = { at: "2026-12-01T10:00:00.000Z", note: "One new file.", screenshots: ["rough.png"], files: [{ path: "src/a.ts", lines: 12 }], moreFiles: 0 };
const OLD = {
  shapeCheck: true,
  shape,
  shapeChecks: [{ ...shape, at: "2026-11-30T10:00:00.000Z" }, shape],
  runSteps: { run: 7, at: "2026-12-01T10:00:00.000Z", risky: 2, changed: 1, read: 3, tried: 0, unseen: 2 },
};
const FILES = {
  "run-steps.json": JSON.stringify({ runs: [{ run: 7, risky: [{ kind: "push", label: "Pushed", command: "git push" }], riskyCount: 1 }] }),
  "help.json": `${JSON.stringify([{ id: "h_1", kind: "recap", at: shape.at, text: "Done.", costUsd: 0.01, model: "sonnet" }], null, 2)}\n`,
};
const PUSH = { name: "Bash", input: { command: "git push origin main" } };
const oldOf = (t: any) => ({ shapeCheck: t.shapeCheck, shape: t.shape, shapeChecks: t.shapeChecks, runSteps: t.runSteps });
const folder = (home: string, id: string) => join(home, "profiles", SLUG, "tickets", id);

let d: Daemon;
let s: Scripts;
let mcp: Mcp;
let root: string;

// The board and its ticket are there before the daemon starts, as after an update.
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-old-"));
  s = new Scripts(scriptDir(root));
  const tag = s.set("old", [{ status: "questions", summary: "Which one?", shape: { note: "new" }, tools: [PUSH] }, { summary: "Finished." }]);
  d = await startDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir },
    before: ({ home, project }) => {
      mkdirSync(folder(home, ID), { recursive: true });
      const board = { name: "Old", slug: SLUG, path: project, baseBranch: "", model: null, createdAt: "2026-10-01T00:00:00.000Z" };
      writeFileSync(join(home, "profiles", SLUG, "profile.json"), `${JSON.stringify(board, null, 2)}\n`);
      const meta = { id: ID, title: "Old one", status: "backlog", mode: "auto", order: 1, createdAt: shape.at, updatedAt: shape.at, ...OLD };
      const yaml = Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`).join("");
      writeFileSync(join(folder(home, ID), "ticket.md"), `---\n${yaml}---\nBuild it. ${tag}`);
      for (const [name, text] of Object.entries(FILES)) writeFileSync(join(folder(home, ID), name), text);
    },
  });
  mcp = await startMcp(d);
}, 60_000);

afterAll(async () => {
  await mcp?.close();
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

test("an old ticket loads, is edited and runs, and keeps every old field and file", async () => {
  const kept = async () => {
    expect(oldOf((await d.api("GET", `${T}/${ID}`)).data)).toEqual(OLD);
    for (const [name, text] of Object.entries(FILES)) expect(readFileSync(join(folder(d.home, ID), name), "utf8")).toBe(text);
  };
  await kept();

  // Edited, by the page and by an AI that still sends the old setting: the edit is saved, the setting is ignored.
  const edit = await d.api("PATCH", `${T}/${ID}`, { title: "Old one, renamed", shapeCheck: false });
  expect([edit.status, edit.data.title]).toEqual([200, "Old one, renamed"]);
  expect((await d.api("PATCH", `${T}/${ID}`, { shapeCheck: "yes" })).status).toBe(200);
  expect((await mcp.call("update_ticket", { id: ID, tags: ["old"], shapeCheck: false })).isError).toBe(false);
  expect((await d.api("GET", `${T}/${ID}`)).data.tags).toEqual(["old"]);
  expect(await mcp.call("update_ticket", { id: ID, shapeCheck: true })).toMatchObject({ isError: false, text: expect.stringContaining("ignored") });
  await kept();

  // Two runs, the first ending as a shape check did: no shape rule in the prompt, and nothing written over the old.
  expect((await d.api("PATCH", `${T}/${ID}`, { status: "ready", oneSession: true })).status).toBe(200);
  const first = await settled(d, SLUG, ID, (x) => x.runCount === 1);
  expect(first.outcome).toBe("needs_input");
  expect(s.runs("old")[0]!.prompt).not.toContain("Shape check is on");
  await kept();
  expect((await d.api("POST", `${T}/${ID}/chat`, { text: "The first." })).status).toBe(202);
  await settled(d, SLUG, ID, (x) => x.runCount === 2);
  await kept();
  // In the file too, not only in the daemon's memory.
  const saved = readFileSync(join(folder(d.home, ID), "ticket.md"), "utf8").split("\n---\n")[0]!.replace(/^---\n/, "");
  expect(oldOf(Bun.YAML.parse(saved))).toEqual(OLD);
}, 60_000);

test("a new ticket's run writes none of them, and their routes are gone", async () => {
  const tag = s.set("new", [{ status: "questions", summary: "Which?", shape: { note: "n" }, tools: [PUSH] }]);
  const id = (await d.api("POST", T, { title: "New one", body: `Build it. ${tag}`, status: "backlog", mode: "auto" })).data.id;
  expect((await d.api("PATCH", `${T}/${id}`, { status: "ready", oneSession: true, shapeCheck: true })).status).toBe(200);
  const v = await settled(d, SLUG, id, (x) => x.runCount === 1);
  expect(oldOf(v)).toEqual({ shapeCheck: undefined, shape: undefined, shapeChecks: undefined, runSteps: undefined });
  for (const name of Object.keys(FILES)) expect(existsSync(join(folder(d.home, id), name))).toBe(false);
  for (const [m, p] of [["GET", "run-steps"], ["POST", "run-steps/seen"], ["GET", "help"], ["POST", "help"]] as const) {
    expect([p, (await d.api(m, `${T}/${id}/${p}`, m === "POST" ? {} : undefined)).status]).toEqual([p, 404]);
  }
}, 60_000);
