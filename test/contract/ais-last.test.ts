// Outside-in contract: the last AI that works stays, an AI is added only once it works, and old settings that name a
// removed one mean the default (contracts/api.md "Removing and adding an AI").
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Ais, P, read, startAis, write } from "./ais-support";
import { settled } from "./runs";

let a: Ais;
const signedOut = (ai: "CODEX" | "AGY" | "GROK", out: boolean) => write(a.d.env[`FAKE_${ai}_STATE`], { signedOut: out });
const again = () => a.ok("POST", "/api/providers/refresh", {});
beforeAll(async () => { a = await startAis(); }, 90_000);
afterAll(async () => { await a?.d.stop(); }, 30_000);

test("an AI is added only when it is signed in, and the last one that works can't be removed", async () => {
  expect((await a.remove("codex")).status).toBe(200);
  signedOut("CODEX", true);
  const no = await a.addAi("codex");
  expect([no.status, no.data.error]).toEqual([409, "Codex isn't signed in yet."]);
  expect(await a.isRemoved("codex")).toBe(true);
  for (const ai of ["AGY", "GROK"] as const) signedOut(ai, true);
  await again();
  const v = await a.look("claude");
  expect([v.canRemove, v.why, v.next]).toEqual([false, "Claude is the only AI that works here. Add another one before you remove it.", null]);
  const last = await a.remove("claude");
  expect([last.status, last.data.error]).toEqual([409, v.why]);
  signedOut("CODEX", false);
  expect((await a.addAi("codex")).status).toBe(200);
  expect((await a.look("claude")).canRemove).toBe(true);
}, 60_000);

test("old settings that name a removed AI break nothing: the default does it", async () => {
  // As an older version saved them.
  const t = await a.ticket("one", { title: "Names Gemini", body: `x ${a.s.set("names", [{ summary: "Done." }])}` });
  const sc = await a.ok("POST", `${P("one")}/schedules`, { name: "Weekly", title: "Weekly look", body: `x ${a.s.set("weekly", [{ summary: "Done." }])}`, cron: "0 9 * * 1", teammate: a.pip }, 201);
  a.d.kill();
  await a.d.exited();
  const edit = (path: string, f: (v: any) => any) => { const file = join(a.d.home, path); write(file, f(read(file))); };
  edit("profiles/one/profile.json", (p) => ({ ...p, provider: "gemini", helperProvider: "gemini", huddleProvider: "gemini", geminiModel: "gemini-old", taskModels: { review: { provider: "gemini", model: "", effort: "" } } }));
  const card = join(a.d.home, `profiles/one/tickets/${t.id}/ticket.md`);
  writeFileSync(card, readFileSync(card, "utf8").replace(/^(provider|model|teammate\w*):.*\n/gm, "").replace(/^---\n/, "---\nprovider: gemini\nmodel: gemini-old\n"));
  edit(`profiles/one/schedules/${sc.id}.json`, (x) => ({ ...x, provider: "gemini", model: "gemini-old" }));
  write(join(a.d.home, "ais.json"), { removed: { gemini: { at: new Date().toISOString(), instead: "claude" } } });
  await a.d.respawn();
  expect(await a.isRemoved("gemini")).toBe(true);
  for (const p of ["teammates", "jobs", "schedules", "huddle-templates", "teammate-gallery"]) expect([p, (await a.d.api("GET", `${P("one")}/${p}`)).status]).toEqual([p, 200]);
  expect((await a.ok("GET", `${P("one")}/teammate-gallery`)).ais.find((x: any) => x.id === "gemini")?.ready ?? false).toBe(false);
  await a.ok("PATCH", `${P("one")}/tickets/${t.id}`, { status: "ready" });
  expect(await settled(a.d, "one", t.id, (v) => v.outcome === "done")).toMatchObject({ conversationProvider: "claude", provider: "claude", model: null, desk: { who: a.pip } });
  await a.ok("POST", `${P("one")}/schedules/${sc.id}/run`, {});
  const made = await (async () => { for (;;) { const r = (await a.ok("GET", `${P("one")}/tickets`)); const x = (r.tickets ?? r).find((y: any) => y.title.startsWith("Weekly look")); if (x) return x; await Bun.sleep(200); } })();
  expect(await settled(a.d, "one", made.id, (v) => v.outcome === "done")).toMatchObject({ conversationProvider: "claude" });
}, 90_000);
