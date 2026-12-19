// Outside-in contract: a main ticket's own run that hits the Claude usage or spend limit waits or carries on, never
// ends "failed". The 17wn case (2026-12-11): the main ticket's chat run added a task (its family changed) and hit the
// spend limit; right after, the same run's quiet "update the status" turn started on the same out-of-usage account,
// hit the limit again, and quiet turns skipped the limit check, so it ended "Run failed (exit 1)" and the plan went
// "Stuck: the run that plans the steps failed". Now no turn follows a limit hit in the same run, and a quiet turn that
// hits the limit waits like any other. With one account it waits for the reset; with B signed in it carries on with B.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, view } from "./runs";

let d: Daemon;
const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-accounts-main-"))));
const SLUG = "mainlimit";
const P = `/api/profiles/${SLUG}`;
const SPEND = "You've hit your individual spend limit · run /usage-credits to raise it, or visit https://claude.ai/admin-settings/usage · your 5-hour limit resets 2:20pm (Asia/Kuala_Lumpur)";

beforeAll(async () => {
  d = await startDaemon({
    env: { FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR", FAKE_ENV_PREFIXES: "CKANBAN_TICKET", FAKE_SCRIPT_DIR: s.dir, FAKE_LIMIT_TEXT: SPEND },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  expect((await d.api("POST", "/api/profiles", { name: "Mainlimit", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const calls = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);
const runsOf = (id: string) => calls().filter((c) => !c.side && c.args.includes("--input-format") && (c.env?.CKANBAN_TICKET ?? "").endsWith(`/${id}`));
const notes = (id: string) => readJsonl(join(d.home, "profiles", SLUG, "tickets", id, "comments.jsonl")).map((c) => c.text as string);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A main ticket with a feature status written before its run, so a run that changes its family is asked to update it. */
async function mainTicket(title: string, name: string, steps: any[]) {
  const m = (await d.api("POST", `${P}/tickets`, { title, body: s.set(name, steps), main: true })).data;
  writeFileSync(join(s.dir, `${SLUG}--${m.id}.name`), name);
  expect((await d.api("POST", `${P}/tickets/${m.id}/status`, { goal: title, next: "Plan the steps" })).status).toBe(200);
  await pause(50);
  return m;
}

// Planning permits research. Codex can finish it even when the only Claude account is spent.
const planThenLimit = (kid: string) => ({ mode: "limit", calls: [{ method: "POST", path: `${P}/tickets`, body: { title: kid, kind: "explore", provider: "codex", body: "Research the plan. RESULT-DONE" } }] });

test("one account: the main ticket's run waits for the reset; no turn follows on the spent account, nothing fails", async () => {
  // A second step that would hit the limit again: before the fix the quiet status turn took it and ended "failed".
  const m = await mainTicket("Feature one", "main-one", [planThenLimit("kid-one"), { mode: "limit" }]);
  expect((await d.api("POST", `${P}/tickets/${m.id}/chat`, { text: "Plan the steps" })).status).toBe(202);
  const v = await until(async () => {
    const t = await view(d, SLUG, m.id);
    return !t.running && t.outcome ? t : null;
  }, 30_000, "the main ticket's run to end");
  expect(v.outcome).toBe("limit");
  expect(v.limit).toMatchObject({ auto: true, message: SPEND });
  expect(s.out("main-one")[0]).toMatchObject({ status: 201, data: { kind: "explore", provider: "codex" } });
  // The task it added runs and ends; the plan waits on the limit instead of going stuck.
  const kid = await until(async () => (await d.api("GET", `${P}/tickets/${m.id}/family`)).data.find((r: any) => r.title === "kid-one" && r.status === "done"), 30_000, "the task to finish");
  expect(kid).toBeTruthy();
  await pause(1500);
  const after = await view(d, SLUG, m.id);
  expect(after.outcome).toBe("limit");
  expect(after.plan?.state).not.toBe("stuck");
  expect(runsOf(m.id)).toHaveLength(1);
  expect(s.left("main-one")).toBe(1);
  const said = notes(m.id);
  expect(said.some((n) => n.startsWith("Usage limit hit: You've hit your individual spend limit"))).toBe(true);
  expect(said.filter((n) => n.startsWith("Run failed") || n.startsWith("Stuck:"))).toEqual([]);
}, 60_000);

test("two accounts: the main ticket's run cut off on A carries on with B in the same conversation", async () => {
  const add = await phone(d, "POST", "/api/claude-signin/accounts/add", {});
  expect(add.data.added).toBe("b");
  const folder = join(d.home, "claude-accounts", "b");
  writeFileSync(join(folder, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "x" } }));
  const m = await mainTicket("Feature two", "main-two", [planThenLimit("kid-two"), { status: "done", summary: "Carried on." }]);
  expect((await d.api("POST", `${P}/tickets/${m.id}/chat`, { text: "Plan the steps" })).status).toBe(202);
  await until(() => runsOf(m.id).length >= 2 || null, 30_000, "the carry-on run");
  const [first, second] = runsOf(m.id);
  expect(first.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  expect(second.env.CLAUDE_CONFIG_DIR).toBe(folder);
  const v = await until(async () => {
    const t = await view(d, SLUG, m.id);
    return !t.running && t.claudeAccount?.name === "B" ? t : null;
  }, 30_000, "the main ticket to carry on with B");
  expect(v.outcome).not.toBe("limit");
  expect(v.outcome).not.toBe("failed");
  expect(v.plan?.state).not.toBe("stuck");
  const said = notes(m.id);
  expect(said.some((n) => n.includes("Carrying on with B"))).toBe(true);
  expect(said.filter((n) => n.startsWith("Run failed") || n.startsWith("Stuck:"))).toEqual([]);
}, 60_000);
