// Outside-in contract: the "only the user" check (contracts/api.md "Who is calling"), on a very busy Mac. Looking up
// the program behind a connection can take many seconds there (test suites, security software checking every file);
// the daemon is started with CKANBAN_CALLER_LOOKUP_DELAY_MS so every look takes 14 s, longer than the old limits of
// 3 s + 10 s. The user's browser is still let through, and pays for the look once per connection; a program the board
// started is still refused, also on a connection it reuses or that first looked like a browser's, or when a job
// detached it from itself. The board's AI and a ticket's AI, "Who does tasks" (taskModels) and the AI of the board's
// meetings and small jobs (huddleProvider, helperProvider) are changed by the user or a run that proves it works now
// (ai-rights.test.ts), never by a caller that proves nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Daemon, until } from "./daemon";
import { defaultId, fixtureBot, startRoomDaemon as startDaemon } from "./huddle-bots";
import { asUserSession } from "./user-browser";

let d: Daemon;
const SLUG = "slowcheck";
const P = `/api/profiles/${SLUG}`;
const DELAY_MS = 14_000;

/** Runs a job's shell command now and gives its output, split on spaces. */
async function job(name: string, command: string): Promise<string[]> {
  const j = (await d.api("POST", `${P}/jobs`, { name, at: new Date(Date.now() + 3_600_000).toISOString(), action: { kind: "command", command } })).data;
  expect((await d.api("POST", `${P}/jobs/${j.id}/run`, {})).status).toBe(200);
  const done = await until(async () => {
    const x = (await d.api("GET", `${P}/jobs/${j.id}`)).data;
    return x.state === "done" || x.state === "failed" ? x : null;
  }, 170_000, "the job");
  return done.result.output.trim().split(/\s+/);
}

beforeAll(async () => {
  d = await startDaemon({ env: { CKANBAN_CALLER_LOOKUP_DELAY_MS: String(DELAY_MS) } });
  expect((await d.api("POST", "/api/profiles", { name: "Slowcheck", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("the only-the-user check on a busy Mac", () => {
  test("the user's browser is let through and looked up once per connection", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Slow Mac", body: "x" })).data;
    const limit = `${P}/tickets/${t.id}/limit`;
    // The page loads (a read, which starts the look), then the user clicks twice.
    const [page, first, second, save] = await asUserSession(d.url, [
      { method: "GET", path: `${P}/tickets/${t.id}`, origin: false },
      { method: "POST", path: limit, body: { auto: false } },
      { method: "POST", path: limit, body: { auto: true } },
      { method: "POST", path: `${P}/huddle-presets`, body: { name: "slowmac", prompt: "You are slowmac." } },
    ]);
    expect(page.status).toBe(200);
    expect([first.status, second.status, save.status]).toEqual([200, 200, 201]);
    // The second click and the save don't look again.
    expect(second.ms).toBeLessThan(2_000);
    expect(save.ms).toBeLessThan(2_000);
  }, 90_000);

  test("a program the board started is refused, also on a connection it reuses or dressed as a browser", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Sneaky slow", body: "x" })).data;
    const url = `http://127.0.0.1:${new URL(d.url).port}`;
    const out = `-s -m 60 -o /dev/null -w '%{http_code} '`;
    const browserish = `-H 'Origin: ${url}' -H 'Sec-Fetch-Mode: cors' -A 'Mozilla/5.0'`;
    const post = (extra: string) => `${out} ${extra} -X POST -H 'content-type: application/json' -d '{"auto":false}' "${url}${P}/tickets/${t.id}/limit"`;
    // One curl, one connection: a read dressed as a browser, then two changes; then one with no Origin (the terminal's
    // way), twice on one connection.
    const command = [
      `curl ${out} ${browserish} "${url}${P}/tickets/${t.id}" --next ${post(browserish)} --next ${post(browserish)}`,
      `curl ${post("")} --next ${post("")}`,
    ].join("; ");
    expect(await job("Sneaky slow", command)).toEqual(["200", "403", "403", "403", "403"]);
    expect((await d.api("GET", `${P}/tickets/${t.id}`)).data.autoContinue).not.toBe(false);
  }, 180_000);

  test("a program a live job detached from itself is still the board's", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Detached", body: "x" })).data;
    const url = `http://127.0.0.1:${new URL(d.url).port}`;
    // The inner shell ends at once, so curl's parent is launchd; the job's shell waits meanwhile (a live job).
    const curl = `curl -s -m 60 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{\\\"auto\\\":false}' ${url}${P}/tickets/${t.id}/limit`;
    const command = `f=$(mktemp); /bin/sh -c "(${curl} > $f) &"; sleep 1; while kill -0 ${process.pid} 2>/dev/null && [ -e $f ] && [ ! -s $f ]; do sleep 1; done; cat $f`;
    expect(await job("Detached", command)).toEqual(["403"]);
    expect((await d.api("GET", `${P}/tickets/${t.id}`)).data.autoContinue).not.toBe(false);
  }, 180_000);
});

describe("a caller that proves nothing can't change the board's AI or a ticket's AI", () => {
  test("a program the board started can't; the terminal and the browser can; the same AI again changes nothing", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Whose AI", body: "x" })).data;
    // The AI of the teammate at its desk.
    expect([t.teammate, t.provider]).toEqual([defaultId, "claude"]);
    const url = `http://127.0.0.1:${new URL(d.url).port}`;
    const patch = (path: string, body: object) => `curl -s -m 60 -o /dev/null -w '%{http_code} ' -X PATCH -H 'content-type: application/json' -d '${JSON.stringify(body)}' "${url}${path}"`;
    // A ticket goes to another AI by handing its desk to a teammate on it; an AI alone hands nothing over.
    const coder = fixtureBot(d, "coder", { provider: "codex" });
    const carry = `${P}/tickets/${t.id}/desk/carry`;
    const hand = `--next -s -m 60 -o /dev/null -w '%{http_code} ' -X POST -H 'content-type: application/json' -d '${JSON.stringify({ who: coder })}' "${url}${carry}"`;
    const out = await job("Sneaky AI", [patch(P, { provider: "codex" }), `${patch(`${P}/tickets/${t.id}`, { provider: "codex" })} ${hand}`, patch(P, { provider: null, stallMinutes: 20 })].join("; "));
    expect(out).toEqual(["403", "403", "403", "200"]);
    expect((await d.api("GET", P)).data.provider ?? null).toBe(null);
    expect((await d.api("GET", P)).data.stallMinutes).toBe(20);
    expect((await d.api("GET", `${P}/tickets/${t.id}`)).data).toMatchObject({ teammate: defaultId, provider: "claude" });
    // The header of a run that isn't working is refused too.
    expect((await d.api("PATCH", P, { provider: "codex" }, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    // The user's terminal (this test process) and the board's page.
    expect((await d.api("PATCH", P, { provider: "codex" })).status).toBe(200);
    expect((await d.api("PATCH", `${P}/tickets/${t.id}`, { provider: "claude" })).status).toBe(200);
    const [board, ticket] = await asUserSession(d.url, [
      { method: "PATCH", path: P, body: { provider: null } },
      { method: "POST", path: carry, body: { who: coder } },
    ]);
    expect([board.status, ticket.status]).toEqual([200, 202]);
    expect((await d.api("GET", P)).data.provider ?? null).toBe(null);
    expect((await d.api("GET", `${P}/tickets/${t.id}`)).data).toMatchObject({ teammate: coder, provider: "codex" });
  }, 180_000);
});

describe("a caller that proves nothing can't change \"Who does tasks\" or the AI of meetings and small jobs", () => {
  test("a run that ended, a made-up meeting seat, a program the board started or detached can't; the user can; the same value again passes", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Whose tasks", body: "x" })).data;
    const url = `http://127.0.0.1:${new URL(d.url).port}`;
    // A row names a teammate or an effort step; the older model and effort are dropped, so they would change nothing.
    const tasks = { review: { teammate: defaultId, effortStep: 1 } };
    const changes: object[] = [{ taskModels: tasks }, { huddleProvider: "codex" }, { helperProvider: "grok" }, { provider: "claude" }];
    const patch = (body: object) => `curl -s -m 60 -o /dev/null -w '%{http_code} ' -X PATCH -H 'content-type: application/json' -d '${JSON.stringify(body)}' "${url}${P}"`;
    const board = async () => (await d.api("GET", P)).data;
    const unchanged = async () => {
      const b = await board();
      expect([b.taskModels ?? null, b.huddleProvider ?? null, b.helperProvider ?? null, b.provider ?? null]).toEqual([null, null, null, null]);
    };
    // A program a job started: every change is refused; the values the board already has pass (a resent form).
    const same = { taskModels: null, huddleProvider: null, helperProvider: "", provider: null, stallMinutes: 21 };
    expect(await job("Sneaky tasks", [...changes.map(patch), patch(same)].join("; "))).toEqual(["403", "403", "403", "403", "200"]);
    expect((await board()).stallMinutes).toBe(21);
    await unchanged();
    // A program a live job detached from itself.
    const detached = `curl -s -m 60 -o /dev/null -w '%{http_code}' -X PATCH -H 'content-type: application/json' -d '{\\\"huddleProvider\\\":\\\"codex\\\"}' ${url}${P}`;
    expect(await job("Detached tasks", `f=$(mktemp); /bin/sh -c "(${detached} > $f) &"; sleep 1; while kill -0 ${process.pid} 2>/dev/null && [ -e $f ] && [ ! -s $f ]; do sleep 1; done; cat $f`)).toEqual(["403"]);
    // The header of a run that isn't working and a made-up meeting seat.
    for (const h of <Record<string, string>[]>[{ "x-ckanban-run": `${SLUG}/${t.id}` }, { "x-ckanban-huddle-agent": "qa" }]) {
      for (const body of changes) expect((await d.api("PATCH", P, body, h)).status).toBe(403);
    }
    await unchanged();
    // The user's terminal (this test process) changes them; then a job resending what is saved passes.
    expect((await d.api("PATCH", P, { taskModels: tasks, huddleProvider: "codex", helperProvider: "grok" })).status).toBe(200);
    const saved = await board();
    expect(saved.taskModels.review).toMatchObject(tasks.review);
    const again = { taskModels: saved.taskModels, huddleProvider: "codex", helperProvider: "grok" };
    expect(await job("Same again", patch(again))).toEqual(["200"]);
    expect((await d.api("PATCH", P, again, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    // The board's page: the Settings "Who does tasks" rows and the AI pickers save.
    const [page] = await asUserSession(d.url, [{ method: "PATCH", path: P, body: { taskModels: { build: { teammate: defaultId, effortStep: -1 } }, huddleProvider: null, helperProvider: null } }]);
    expect(page.status).toBe(200);
    const after = await board();
    expect(after.taskModels).toEqual({ build: { model: "", effort: "", provider: "claude", teammate: defaultId, effortStep: -1 } });
    expect([after.huddleProvider ?? null, after.helperProvider ?? null]).toEqual([null, null]);
  }, 240_000);
});
