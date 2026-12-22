// Outside-in contract: Gemini and Grok read a message sent while they work only after the whole turn (no steering,
// capability `steer` off). Send now (POST /queued/:msgId on such a message) ends the turn early, and the message
// starts the next turn of the same run; the run is not stopped and the message is never left unsent.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { fixtureBot, startAgentDaemon as startDaemon } from "./huddle-bots";

let d: Daemon;
const SLUG = "acpnow";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;

beforeAll(async () => {
  d = await startDaemon();
  expect((await d.api("POST", "/api/profiles", { name: "acpnow", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const newTicket = async (body: Record<string, unknown>) => {
  const r = await d.api("POST", `${P}/tickets`, body);
  expect(r.status).toBe(201);
  return r.data;
};
const ticket = async (id: string) => (await d.api("GET", T(id))).data;
const activity = (id: string) => {
  const f = join(d.home, "profiles", SLUG, "tickets", id, "activity.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
};

describe("Send now on a Gemini or Grok message waiting for the turn", () => {
  test("the providers list says which AIs steer", async () => {
    const list = (await d.api("GET", "/api/providers")).data as any[];
    const steer = Object.fromEntries(list.map((p) => [p.id, p.capabilities.steer]));
    expect(steer).toEqual({ claude: true, codex: true, gemini: false, grok: false });
  });

  for (const provider of ["gemini", "grok"]) {
    test(`${provider}: the turn ends early and the message goes next`, async () => {
      const t = await newTicket({ title: `Long turn SLEEP (${provider})`, teammate: fixtureBot(d, provider), status: "ready", mode: "auto" });
      await until(async () => (await ticket(t.id)).lastActivity === "Running sleep", 30_000, "the card to show the running command");
      const text = `read me now ${provider}`;
      expect((await d.api("POST", `${T(t.id)}/chat`, { text })).status).toBe(202);
      const q = await until(async () => ((await ticket(t.id)).queued ?? []).find((m: any) => m.text === text && m.state === "queued") ?? null, 10_000, "the message to wait");
      expect((await d.api("POST", `${T(t.id)}/queued/${q.id}`, {})).status).toBeLessThan(300);
      // The fake answers the next prompt "Done: <its first line>": the message was read, in the same run.
      await until(async () => {
        const v = await ticket(t.id);
        return !(v.queued ?? []).length && activity(t.id).includes(`Done: ${text}`) ? v : null;
      }, 30_000, "the message to be answered");
      const v = await until(async () => {
        const x = await ticket(t.id);
        return x.running ? null : x;
      }, 30_000, "the run to end");
      expect(v.queued ?? []).toEqual([]);
      expect(v.outcome).not.toBe("stopped");
      // One run: Send now didn't stop it and start another.
      expect(activity(t.id).split("\n").filter((l) => l.includes('"ckanban_run"')).length).toBe(1);
    }, 70_000);
  }
});
