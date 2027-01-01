// For the tests of removing an AI (ais-*.test.ts): a daemon with two boards and teammates on several AIs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, type StartOptions, until } from "./daemon";
import { defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
import { Scripts, scriptDir, view } from "./runs";

export const P = (slug: string) => `/api/profiles/${slug}`;
export const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));
export const write = (f: string, v: unknown) => writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`);

export async function startAis(opts: StartOptions = {}) {
  const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-ais-"))));
  const d = await startRoomDaemon({ ...opts, env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "300", ...opts.env } });
  for (const slug of ["one", "two"]) {
    const path = join(d.project, slug);
    mkdirSync(path, { recursive: true });
    const r = await d.api("POST", "/api/profiles", { name: slug[0].toUpperCase() + slug.slice(1), path });
    if (r.status !== 201) throw new Error(r.text);
  }
  return new Ais(d, s);
}

export class Ais {
  constructor(readonly d: Daemon, readonly s: Scripts) {}
  readonly pip = defaultId;
  async ok(m: string, path: string, body?: unknown, status = 200) {
    const r = await this.d.api(m, path, body);
    if (r.status !== status) throw new Error(`${m} ${path}: ${r.status} ${r.text}`);
    return r.data;
  }
  /** The AI by its own name, as older versions made it. */
  own(ai: string, label = ai[0].toUpperCase() + ai.slice(1)) { return fixtureBot(this.d, ai, { provider: ai }, label); }
  async add(name: string, provider: string, more: object = {}) {
    return (await this.ok("POST", `${P("one")}/teammates/create`, { name, provider, scope: "global", instructions: `You are ${name}.`, ...more }, 201)).teammate.name as string;
  }
  team(slug = "one") { return this.ok("GET", `${P(slug)}/teammates`); }
  async mate(id: string, slug = "one") { return (await this.team(slug)).teammates.find((t: any) => t.name === id); }
  ticket(slug: string, more: object) { return this.ok("POST", `${P(slug)}/tickets`, { title: "A desk", body: "x", mode: "auto", status: "backlog", ...more }, 201); }
  view(slug: string, id: string) { return view(this.d, slug, id); }
  /** A ticket whose conversation is with Codex; `stays` keeps it at work. */
  async onCodex(slug: string, teammate: string, title: string, stays = false) {
    const t = await this.ticket(slug, { title, body: `x ${this.s.set(title, [{ summary: "Carried on." }, { summary: "Again." }])} ${stays ? "SLEEP" : "RESULT-DONE"}`, status: "ready", teammate });
    await until(async () => { const v = await this.view(slug, t.id); return stays ? v.running && readFileSync(this.d.env.FAKE_CODEX_LOG, "utf8").split("\n").some((l) => l.includes('"turn/start"') && l.includes(`[fake:${title}]`)) : v.sessionStarted && !v.running; }, 30_000, `${title} ${stays ? "at work" : "answered"}`);
    return t.id as string;
  }
  ais() { return this.ok("GET", "/api/providers"); }
  async isRemoved(ai: string) { return (await this.ais()).find((a: any) => a.id === ai).removed as boolean; }
  look(ai: string, slug = "one") { return this.ok("GET", `${P(slug)}/ais/${ai}/removal`); }
  /** As the window sends it: what is preset, unless `more` says otherwise. */
  async remove(ai: string, more: any = {}, slug = "one") {
    const v = await this.look(ai, slug);
    const teammates = { ...Object.fromEntries(v.teammates.map((t: any) => [t.id, t.preset])), ...more.teammates };
    const items = v.teammates.filter((t: any) => teammates[t.id] === "delete").flatMap((t: any) => [...t.jobs, ...t.desks]);
    return this.d.api("POST", `${P(slug)}/ais/${ai}/remove`, { version: v.version, default: null, ...more, teammates, takers: { ...Object.fromEntries(items.map((i: any) => [i.key, i.suggested])), ...more.takers } });
  }
  undo(id: string, slug = "one") { return this.d.api("POST", `${P(slug)}/ais/undo-remove`, { id }); }
  addAi(ai: string, headers = {}) { return this.d.api("POST", `${P("one")}/ais/${ai}/add`, {}, headers); }
  records(folder: "ais-removed" | "teammates-deleted") { const f = join(this.d.home, folder); return existsSync(f) ? readdirSync(f) : []; }
  index() { const { revision: _, ...i } = read(join(this.d.home, "bots-v1/active/index.json")); return { ...i, bots: i.bots.map(({ generation: _g, ...b }: any) => b) }; }
}
