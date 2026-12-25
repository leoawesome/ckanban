// Outside-in contract: a follow-up on a ticket parked in Done whose run a usage limit cuts off comes again after the
// reset (contracts/api.md "What a follow-up waits for"), also over a restart, instead of being lost; a message the user
// sent to that run goes out then, from Review.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { parseTicketFile, readJsonl } from "./files";
import { startRoomDaemon } from "./huddle-bots";
import { writeRemoteJson } from "./phone";
import { running, Scripts, scriptDir, settled, type Step, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "follow-limit";
const P = `/api/profiles/${SLUG}`;
const well: Step = { status: "done", text: "Nothing new.", summary: "Nothing new." };
const atLimit: Step = { mode: "limit", limitResetInS: 3600 };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-followlimit-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "300" }, before: ({ home }) => writeRemoteJson(home, true) });
  expect((await d.api("POST", "/api/profiles", { name: "Follow limit", path: d.project, workspace: "folder" })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const file = (id: string) => join(d.home, "profiles", SLUG, "tickets", id, "ticket.md");
const meta = (id: string) => parseTicketFile(readFileSync(file(id), "utf8")).meta;
const notes = (id: string) => readJsonl(join(d.home, "profiles", SLUG, "tickets", id, "comments.jsonl")).map((c) => c.text as string);
/** The board restarts, with `edit` made to the ticket's file in between. */
async function restart(id: string, edit: (text: string) => string = (t) => t) {
  d.kill();
  await d.exited();
  writeFileSync(file(id), edit(readFileSync(file(id), "utf8")));
  await d.respawn();
}
/** A Done card whose follow-up is woken now and whose runs follow `steps`. */
async function woken(name: string, steps: Step[], main: boolean): Promise<string> {
  const r = await d.api("POST", `${P}/tickets`, { title: name, body: s.set(name, steps) });
  expect(r.status).toBe(201);
  const id = r.data.id;
  writeFileSync(join(s.dir, `${SLUG}--${id}.name`), name);
  expect((await d.api("PATCH", `${P}/tickets/${id}`, { status: "done" })).status).toBe(200);
  if (!main) writeFileSync(file(id), readFileSync(file(id), "utf8").replace(/^main: true\n/m, ""));
  expect(!!(await view(d, SLUG, id)).main).toBe(main);
  expect((await d.api("POST", `${P}/tickets/${id}/follow-up`, { after: "2h", note: "Check the reply" })).status).toBeLessThan(300);
  expect((await d.api("POST", `${P}/tickets/${id}/follow-up/now`, {})).status).toBeLessThan(300);
  return id;
}

for (const main of [true, false]) {
  test(`${main ? "main" : "ordinary"}: the follow-up comes again after the reset, once, also over a restart`, async () => {
    const name = `cut-${main}`;
    const id = await woken(name, [atLimit, well, well], main);
    const t = await settled(d, SLUG, id, (x) => x.outcome === "limit" && !x.runStartedAt);
    expect(t).toMatchObject({ status: "done", followUp: { note: "Check the reply", cancelOnReply: true } });
    expect(Date.parse(t.followUp.dueAt)).toBe(Date.parse(t.limit.resetAt) + 60_000);
    expect(notes(id).at(-1)).toMatch(/^Usage limit hit: .*\nIts follow-up comes again at \d{1,2}:\d\d\.$/);
    await restart(id);
    await Bun.sleep(1200);
    expect(s.runs(name)).toHaveLength(1);
    expect(meta(id).followUp).toEqual(t.followUp);
    // The limit has reset.
    const due = new Date(Date.now() - 1000).toISOString();
    await restart(id, (x) => x.replaceAll(t.followUp.dueAt, due));
    const after = await settled(d, SLUG, id, (x) => s.runs(name).length === 2 && x.outcome === "done" && !x.runStartedAt);
    expect(after.status).toBe("done");
    expect(after.followUp ?? null).toBeNull();
    expect(s.runs(name)[1].prompt).toContain("Check the reply");
    await Bun.sleep(1200);
    expect(s.runs(name)).toHaveLength(2);
  }, 90_000);
}

test("a message the cut-off run never read isn't lost: the ticket goes to Review and waits for the reset", async () => {
  const name = "unread";
  const gate = s.gate(name);
  const id = await woken(name, [{ ...atLimit, waitFile: gate.file }, well], false);
  await running(d, SLUG, id);
  await until(() => s.runs(name).length === 1, 20_000, "the run to take its step");
  expect((await d.api("POST", `${P}/tickets/${id}/chat`, { text: "Use blue, please." })).status).toBeLessThan(300);
  gate.release();
  const t = await settled(d, SLUG, id, (x) => x.outcome === "limit" && !x.runStartedAt);
  expect(t.status).toBe("review");
  expect(t.followUp ?? null).toBeNull();
  expect(t.queued).toMatchObject([{ text: "Use blue, please.", state: "held" }]);
  expect(notes(id).at(-1)).toContain("It continues automatically at");
}, 60_000);
