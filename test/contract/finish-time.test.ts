// Outside-in contract: a working ticket's finish time (`finishTime`) and the one note in its chat when it runs late.
// See contracts/api.md (TicketView) and contracts/data-files.md (run-times.json, "Caches").
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { type Daemon, until } from "./daemon";
import { parseTicketFile } from "./files";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { events, Scripts, scriptDir, sessionSaved, settled, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "times";
const T = `/api/profiles/${SLUG}/tickets`;
const MIN = 60_000;
const WAIT = 60_000;
const timesFile = () => join(d.home, "profiles", SLUG, "run-times.json");
const times = () => JSON.parse(readFileSync(timesFile(), "utf8"));
/** The board's history: `n` past runs of 11 to 20 minutes. */
const history = (n: number) => writeFileSync(timesFile(), JSON.stringify({ version: 1, filled: true, kinds: { card: past(n) } }));
const past = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `t_old${i}`, at: new Date(Date.now() - 864e5 + i).toISOString(), ms: (11 + (i % 10)) * MIN }));

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-times-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, CKANBAN_TICK_MS: "300" } });
  expect((await d.api("POST", "/api/profiles", { name: SLUG, path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

/** A ticket whose first work run waits at a gate. */
async function working(title: string, steps: object[] = []) {
  const name = title.toLowerCase().replace(/\W+/g, "");
  const gate = s.gate(name);
  const made = await d.api("POST", T, { title, body: `Do it. ${s.set(name, [{ waitFile: gate.file }, ...steps])}`, status: "backlog", mode: "auto" });
  expect(made.status, made.text).toBe(201);
  const started = await d.api("PATCH", `${T}/${made.data.id}`, { status: "ready", oneSession: true });
  expect(started.status, started.text).toBe(200);
  const t = await until(async () => { const v = await view(d, SLUG, made.data.id); return v.running && v.finishTime ? v : null; }, WAIT, "the run to start");
  return { name, id: made.data.id as string, t, release: gate.release };
}

/** The run started `min` minutes ago: its start and times move back in the file, as if that time had passed. */
function ago(id: string, min: number) {
  const file = join(d.home, "profiles", SLUG, "tickets", id, "ticket.md");
  const { meta, body } = parseTicketFile(readFileSync(file, "utf8"));
  const back = (at: string) => new Date(Date.parse(at) - min * MIN).toISOString();
  meta.runStartedAt = back(meta.runStartedAt);
  for (const k of ["from", "by", "late", "guess"]) meta.finishTime[k] = back(meta.finishTime[k]);
  writeFileSync(file, `---\n${YAML.stringify(meta, { lineWidth: 0 })}---\n${body}`);
}
const lateNotes = async (id: string) => ((await view(d, SLUG, id)).boardNotes ?? []).filter((n: any) => n.late);

test("with too few past runs a first run gets no time, and one that ends well joins the history", async () => {
  history(9);
  const run = await working("The tenth");
  expect(Object.keys(run.t.finishTime).sort()).toEqual(["from", "kind"]);
  expect(run.t.finishTime.kind).toBe("card");
  run.release();
  const over = await settled(d, SLUG, run.id, (t) => t.outcome === "done", WAIT);
  expect(over.finishTime ?? null).toBeNull();
  await until(() => times().kinds.card.length === 10, WAIT, "the run in the history");
  expect(times().kinds.card.at(-1)).toMatchObject({ id: run.id });

  // A reply that does the work: too few long ones yet, so only its start; a quick one says nothing and isn't kept.
  const gate = s.gate("reply");
  expect((await d.api("POST", `${T}/${run.id}/chat`, { text: `Also this. ${s.set("reply", [{ waitFile: gate.file }])}` })).status).toBe(202);
  const reply = await until(async () => { const v = await view(d, SLUG, run.id); return v.running && v.finishTime ? v : null; }, WAIT, "the reply to start");
  expect(reply.finishTime).toEqual({ kind: "reply", from: expect.any(String) });
  gate.release();
  await until(async () => { const v = await view(d, SLUG, run.id); return !v.running && !v.finishTime; }, WAIT, "the reply to end");
  expect(times().kinds.reply).toBeUndefined();

  // A later run is guessed like a first one: now there are ten.
  expect((await d.api("PATCH", `${T}/${run.id}`, { status: "ready" })).status).toBe(200);
  const later = await until(async () => { const v = await view(d, SLUG, run.id); return v.finishTime?.kind === "card" ? v : null; }, WAIT, "the later run to start");
  expect(Date.parse(later.finishTime.by)).toBeGreaterThan(Date.parse(later.finishTime.from));
  await settled(d, SLUG, run.id, (t) => t.outcome === "done", WAIT);
}, 3 * WAIT);

test("a feature with two tasks shows when both are usually done", async () => {
  writeFileSync(timesFile(), JSON.stringify({ version: 1, filled: true, features: true, kinds: { feature2: past(10) } }));
  const gates = ["fa", "fb"].map((n) => s.gate(n));
  const tasks = gates.map((g, i) => ({ method: "POST", path: T, body: { title: `Part ${i}`, kind: "build", planKey: `p${i}`, body: `x ${s.set(`part${i}`, [{ waitFile: g.file }])}` } }));
  const made = await d.api("POST", T, { title: "The feature", body: `Do it. ${s.set("lead", [{ calls: tasks }, {}, {}, {}])}`, status: "ready", mode: "auto", main: true });
  expect(made.status, made.text).toBe(201);
  const t = await until(async () => { const v = await view(d, SLUG, made.data.id); return v.familyCard?.finishAll ? v : null; }, WAIT, "the feature's time");
  const all = t.familyCard.finishAll;
  expect(Date.parse(all.by) % (5 * MIN)).toBe(0);
  expect(Date.parse(all.by)).toBeGreaterThanOrEqual(Date.parse(all.from) + 17 * MIN);
  // The tasks have no past runs of their kind, and so no time of their own.
  expect(t.familyCard.finish).toBeUndefined();
  gates.forEach((g) => g.release());
  await until(async () => (await view(d, SLUG, made.data.id)).familyCard.toolsDone === 2, WAIT, "both tasks to end");
}, 2 * WAIT);

test("a late run: one note, the same times and no second note after a restart, no alert", async () => {
  history(10);
  const again = s.gate("again");
  const run = await working("The late one", [{ waitFile: again.file }]);
  const f = run.t.finishTime;
  // 3 in 4 of the runs took up to 17 minutes; the times shown are on full 5 minutes.
  for (const k of ["by", "guess"]) expect(Date.parse(f[k]) % (5 * MIN)).toBe(0);
  expect(Date.parse(f.by)).toBeGreaterThan(Date.parse(f.from) + 10 * MIN);
  expect(Date.parse(f.late)).toBeGreaterThanOrEqual(Date.parse(f.by));
  expect(Date.parse(f.guess)).toBeGreaterThan(Date.parse(f.late));
  await Bun.sleep(1000);
  expect(await lateNotes(run.id)).toEqual([]);

  const seen = await events(d);
  const alerts = async () => (await d.api("GET", "/api/messages")).data;
  const before = await alerts();
  // Only a session Claude has saved carries on after a restart.
  await until(() => s.runs(run.name).length === 1, WAIT, "the run to take its first step");
  await sessionSaved(d, s.runs(run.name)[0].cwd, (await view(d, SLUG, run.id)).sessionId, WAIT);
  ago(run.id, (Date.parse(f.late) - Date.now()) / MIN + 1);
  const [note] = await until(async () => { const n = await lateNotes(run.id); return n.length ? n : null; }, WAIT, "the late note");
  expect(note).toMatchObject({ ticketId: run.id, text: "Taking longer than usual." });
  const late = (await view(d, SLUG, run.id)).finishTime;
  expect(note).toMatchObject({ late: late.from, guess: late.guess });
  await Bun.sleep(1500);
  expect(await lateNotes(run.id)).toHaveLength(1);
  // It stays where it is, asks for nothing and tells nobody.
  const t = await view(d, SLUG, run.id);
  expect(t).toMatchObject({ status: "in_progress", running: true });
  expect(t.attention ?? null).toBeNull();
  expect(await alerts()).toEqual(before);
  expect(seen.all.filter((e) => e.type === "notify" || e.type === "messages.updated")).toEqual([]);
  seen.close();

  // The board stops in the middle of the run and carries on with it.
  d.kill("SIGTERM");
  await d.exited();
  await d.respawn();
  const back = await until(async () => { const v = await view(d, SLUG, run.id).catch(() => null); return v?.running ? v : null; }, WAIT, "the run to carry on");
  expect(back.finishTime).toMatchObject({ from: late.from, by: late.by, late: late.late, guess: late.guess });
  await Bun.sleep(1500);
  expect(await lateNotes(run.id)).toHaveLength(1);
  again.release();
  await settled(d, SLUG, run.id, (x) => x.outcome === "done", WAIT);
  // The history keeps what the run was told.
  const kept = await until(() => times().kinds.card.find((r: any) => r.id === run.id), WAIT, "the run in the history");
  expect(kept).toMatchObject({ by: late.by, noted: back.finishTime.noted });
}, 3 * WAIT);
