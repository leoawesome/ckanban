// Outside-in contract: what a run did (contracts/api.md, "What a run did"). At a run's end the board reads that run's
// tool calls and keeps the commands worth a look and the files read, changed and tried in the ticket's
// run-steps.json, with a small `runSteps` summary on the ticket; only the user can mark the steps seen.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled, sh } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "steps";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-steps-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir },
    before: ({ project }) => {
      mkdirSync(project, { recursive: true });
      sh(["git", "init", "-q", "-b", "main"], project);
      sh(["git", "config", "user.name", "Contract"], project);
      sh(["git", "config", "user.email", "contract@example.com"], project);
      if (!existsSync(join(project, "README.md"))) writeFileSync(join(project, "README.md"), "# Contract test project\n");
      sh(["git", "add", "-A"], project);
      sh(["git", "commit", "-q", "-m", "first"], project);
    },
  });
  writeRemoteJson(d.home, true);
  expect((await d.api("POST", "/api/profiles", { name: "Steps", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const T = `/api/profiles/${SLUG}/tickets`;

describe("what a run did", () => {
  test("risky commands, files read, changed and tried; seen is the user's", async () => {
    const tag = s.set("Steps", [{
      tools: [
        { name: "Bash", input: { command: "ls && bun test" } },
        { name: "Bash", input: { command: "git push origin HEAD:main" } },
        { name: "Bash", input: { command: "brew install jq" }, error: "Exit code 1" },
        { name: "Bash", input: { command: "rm -rf /opt/elsewhere/old" } },
        { name: "Read", input: { file_path: "README.md" } },
        { name: "Edit", input: { file_path: "src/app.ts" } },
        { name: "Edit", input: { file_path: "src/b.ts" }, error: "<tool_use_error>File has not been read yet.</tool_use_error>" },
      ],
    }]);
    const r = await d.api("POST", T, { title: "Steps", body: `Do it. ${tag}`, status: "ready", mode: "auto" });
    expect(r.status).toBe(201);
    const id = r.data.id;
    const v = await settled(d, SLUG, id, (x) => x.status === "review" && !x.running);
    expect(v.runSteps).toMatchObject({ risky: 3, changed: 1, read: 1, tried: 1, unseen: 3 });

    const list = await d.api("GET", `${T}/${id}/run-steps`);
    expect(list.status).toBe(200);
    const run = list.data.runs[0];
    expect(run.risky.map((x: any) => x.kind)).toEqual(["push", "install", "delete"]);
    expect(run.risky[1].failed).toBe(true);
    expect(run.changed).toEqual(["src/app.ts"]);
    expect(run.read).toEqual(["README.md"]);
    expect(run.tried).toEqual([{ path: "src/b.ts", why: "File has not been read yet." }]);
    const file = JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "tickets", id, "run-steps.json"), "utf8"));
    expect(file.runs).toHaveLength(1);

    // A run can't hide its own steps, nor set them through PATCH.
    expect((await d.api("POST", `${T}/${id}/run-steps/seen`, {}, { "x-ckanban-run": `${SLUG}/${id}` })).status).toBe(403);
    await d.api("PATCH", `${T}/${id}`, { runSteps: null }, { "x-ckanban-run": `${SLUG}/${id}` });
    expect((await d.api("GET", `${T}/${id}`)).data.runSteps.unseen).toBe(3);

    // A program on this Mac without the browser check is refused; the user's page (here the phone pass) is not.
    expect((await d.api("POST", `${T}/${id}/run-steps/seen`, {})).status).toBe(403);
    const seen = await phone(d, "POST", `${T}/${id}/run-steps/seen`, {});
    expect(seen.status).toBe(200);
    expect(seen.data.runSteps).toMatchObject({ risky: 3, unseen: 0 });
  }, 60_000);

  test("a run that only reads leaves no warning", async () => {
    const tag = s.set("Quiet", [{ tools: [{ name: "Bash", input: { command: "git status && git diff" } }, { name: "Read", input: { file_path: "README.md" } }] }]);
    const r = await d.api("POST", T, { title: "Quiet", body: `Do it. ${tag}`, status: "ready", mode: "auto" });
    const v = await settled(d, SLUG, r.data.id, (x) => x.status === "review" && !x.running);
    expect(v.runSteps).toMatchObject({ risky: 0, read: 1, unseen: 0 });
  }, 60_000);
});
