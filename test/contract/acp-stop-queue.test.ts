// Outside-in contract: a chat message a Gemini or Grok run never read (sent while it worked, or the one that started a
// run stopped before the agent was ready) is left "unsent" by Stop, and a daemon restart never sends it on its own.
// The live check of t_20261211_xfd6 saw such messages answered after a restart; this pins the board's side.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { fixtureBot, startAgentDaemon as startDaemon } from "./huddle-bots";
import { parseTicketFile, readJsonl } from "./files";

let d: Daemon;
const SLUG = "acpq";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;

beforeAll(async () => {
  d = await startDaemon();
  expect((await d.api("POST", "/api/profiles", { name: "acpq", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const meta = (id: string) => parseTicketFile(readFileSync(join(d.home, "profiles", SLUG, "tickets", id, "ticket.md"), "utf8")).meta;
const newTicket = async (body: Record<string, unknown>) => {
  const r = await d.api("POST", `${P}/tickets`, body);
  expect(r.status).toBe(201);
  return r.data;
};
const ticket = async (id: string) => (await d.api("GET", T(id))).data;
const runs = (id: string) => readJsonl(join(d.home, "profiles", SLUG, "tickets", id, "activity.jsonl")).filter((l: any) => l.event.type === "ckanban_run").length;
const stopped = (id: string) =>
  until(async () => {
    const x = await ticket(id);
    return !x.running && x.status !== "in_progress" ? x : null;
  }, 30_000, "the run to stop");
const states = (t: any) => ((t.queued ?? []) as any[]).map((q) => [q.text, q.state]);

describe("Stop leaves a Gemini or Grok run's unread message unsent, and a restart doesn't send it", () => {
  const made: { id: string; text: string }[] = [];

  for (const provider of ["gemini", "grok"]) {
    test(`${provider}: a message sent while it works, then Stop`, async () => {
      const t = await newTicket({ title: `Mid-run message SLEEP (${provider})`, teammate: fixtureBot(d, provider), status: "ready", mode: "auto" });
      await until(async () => (await ticket(t.id)).lastActivity === "Running sleep", 30_000, "the card to show the running command");
      expect((await d.api("POST", `${T(t.id)}/chat`, { text: `stop after this ${provider}` })).status).toBe(202);
      expect((await d.api("POST", `${T(t.id)}/stop`, {})).status).toBeLessThan(300);
      const v = await stopped(t.id);
      expect(states(v)).toEqual([[`stop after this ${provider}`, "unsent"]]);
      expect(meta(t.id).queued.map((q: any) => q.state)).toEqual(["unsent"]);
      made.push({ id: t.id, text: `stop after this ${provider}` });
    }, 70_000);

    test(`${provider}: the message that starts a reply, stopped before the agent is ready`, async () => {
      const t = await newTicket({ title: `Early stop (${provider})`, teammate: fixtureBot(d, provider), status: "review" });
      const text = `Run SLEEP now ${provider}`;
      expect((await d.api("POST", `${T(t.id)}/chat`, { text })).status).toBe(202);
      expect((await d.api("POST", `${T(t.id)}/stop`, {})).status).toBeLessThan(300);
      const v = await stopped(t.id);
      expect(states(v)).toEqual([[text, "unsent"]]);
      made.push({ id: t.id, text });
    }, 70_000);
  }

  test("after a daemon restart they are still unsent, and no run starts for them", async () => {
    expect(made).toHaveLength(4);
    const before = made.map((m) => runs(m.id));
    d.kill("SIGTERM");
    await d.respawn();
    // The board's restart work (resuming cut-off replies, answering held messages) is done within a few seconds.
    await Bun.sleep(4_000);
    for (const [i, m] of made.entries()) {
      const t = await ticket(m.id);
      expect(t.running).toBeFalsy();
      expect(states(t)).toEqual([[m.text, "unsent"]]);
      expect(runs(m.id)).toBe(before[i]);
    }
  }, 60_000);
});
