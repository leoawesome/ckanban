// Outside-in contract: "Ideas Claude didn't act on" (`ideas` and `ideaCards` on a ticket, from the result line's
// `ideas`). A run's ideas are kept with ids; the user makes one into a Backlog ticket or dismisses it (user only, once
// each). See contracts/schemas/ticket.schema.json and contracts/api.md (idea-cards).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "ideas";
const T = `/api/profiles/${SLUG}/tickets`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-ideas-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Ideas", path: d.project })).status).toBe(201);
  // User-only actions go through the phone access listener (phone.ts), as the user's own browser.
  writeRemoteJson(d.home, true);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

describe("ideas", () => {
  test("a run's ideas are kept, and each can become a Backlog ticket or be dismissed, once", async () => {
    const steps = [{ summary: "Fixed the login bug.", tryIt: "Log in twice", ideas: [{ title: " Rename the auth module ", why: "Its name is misleading." }, "Split the settings page", { why: "no title" }] }];
    const r = await d.api("POST", T, { title: "Fix login", body: `Do it. ${s.set("fix-login", steps)}`, status: "ready", mode: "auto" });
    expect(r.status).toBe(201);
    const v = await settled(d, SLUG, r.data.id, (x) => x.runCount === 1);
    expect(v.ideas.map((i: any) => [i.title, i.why])).toEqual([["Rename the auth module", "Its name is misleading."], ["Split the settings page", ""]]);
    const [a, b] = v.ideas;
    expect(a.id).not.toBe(b.id);
    expect(a.at).toBe(b.at);
    const card = (id: string) => `${T}/${r.data.id}/idea-cards/${encodeURIComponent(id)}`;

    // Only the user answers: a run or another program is refused.
    expect((await d.api("PUT", card(a.id), { state: "ticket" }, { "x-ckanban-run": `${SLUG}/${r.data.id}` })).status).toBe(403);
    expect((await d.api("PUT", card(a.id), { state: "ticket" })).status).toBe(403);
    expect((await phone(d, "PUT", card(a.id), { state: "maybe" })).status).toBe(400);
    expect((await phone(d, "PUT", card("nope"), { state: "ticket" })).status).toBe(404);

    const made = await phone(d, "PUT", card(a.id), { state: "ticket" });
    expect(made.status).toBe(200);
    const c = made.data.ideaCards[a.id];
    expect(c.state).toBe("ticket");
    const nt = (await d.api("GET", `${T}/${c.ticketId}`)).data;
    expect(nt.title).toBe("Rename the auth module");
    expect(nt.status).toBe("backlog");
    expect(nt.body).toContain("Its name is misleading.");
    expect(nt.body).toContain(r.data.id);
    expect((await phone(d, "PUT", card(a.id), { state: "dismissed" })).status).toBe(409);

    const gone = await phone(d, "PUT", card(b.id), { state: "dismissed" });
    expect(gone.status).toBe(200);
    expect(gone.data.ideaCards[b.id].state).toBe("dismissed");
    expect((await phone(d, "PUT", card(b.id), { state: "ticket" })).status).toBe(409);
  });

  test("Check and do it here marks an idea doing once; open undoes only doing", async () => {
    const steps = [{ summary: "Done.", tryIt: "x", ideas: ["Idea one", "Idea two", "Idea three"] }];
    const r = await d.api("POST", T, { title: "Check ideas", body: `Do it. ${s.set("check-ideas", steps)}`, status: "ready", mode: "auto" });
    const v = await settled(d, SLUG, r.data.id, (x) => x.runCount === 1);
    const [a, b, c] = v.ideas;
    const card = (id: string) => `${T}/${r.data.id}/idea-cards/${encodeURIComponent(id)}`;
    expect((await d.api("PUT", card(a.id), { state: "doing" })).status).toBe(403);

    // Two taps at once: exactly one marks it.
    const both = await Promise.all([phone(d, "PUT", card(a.id), { state: "doing" }), phone(d, "PUT", card(a.id), { state: "doing" })]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    const now = (await d.api("GET", `${T}/${r.data.id}`)).data;
    expect(now.ideaCards[a.id].state).toBe("doing");
    expect((await phone(d, "PUT", card(a.id), { state: "ticket" })).status).toBe(409);
    expect((await phone(d, "PUT", card(a.id), { state: "dismissed" })).status).toBe(409);

    // open: the page's message couldn't be sent, so the idea is open again (and can be checked again).
    const back = await phone(d, "PUT", card(a.id), { state: "open" });
    expect(back.status).toBe(200);
    expect(back.data.ideaCards?.[a.id]).toBeUndefined();
    expect((await phone(d, "PUT", card(a.id), { state: "doing" })).status).toBe(200);

    // open never reopens a made ticket or a dismissed idea.
    expect((await phone(d, "PUT", card(b.id), { state: "dismissed" })).status).toBe(200);
    expect((await phone(d, "PUT", card(b.id), { state: "open" })).status).toBe(409);
    expect((await phone(d, "PUT", card(b.id), { state: "doing" })).status).toBe(409);
    expect((await phone(d, "PUT", card(c.id), { state: "open" })).status).toBe(200);
  });

  test("a run without ideas writes none", async () => {
    const r = await d.api("POST", T, { title: "Plain", body: `Do it. ${s.set("plain", [{ summary: "Done.", tryIt: "x" }])}`, status: "ready", mode: "auto" });
    const v = await settled(d, SLUG, r.data.id, (x) => x.runCount === 1);
    expect(v.ideas).toBeUndefined();
  });

  test("a task's ideas reach its main ticket in the update that says it finished, only its newest run's", async () => {
    // Blocked, so the plan stays open for the second run's update.
    const steps = [
      { status: "blocked" as const, summary: "Built it.", tryIt: "x", ideas: [{ title: "Fix the clock", why: "It shows UTC,\nnot local time." }, "Split the settings page"] },
      { summary: "Built the rest.", tryIt: "x" },
    ];
    // The main ticket's first run makes the task; its later ones are the wakes.
    const wakes = s.set("wakes", [{ calls: [{ method: "POST", path: T, body: { title: "Build", body: s.set("task", steps), kind: "build" } }], summary: "Started it." }, { summary: "Read." }, { summary: "Read." }]);
    const main = (await d.api("POST", T, { title: "Desk", body: `Go. ${wakes}`, main: true, mode: "auto", status: "ready" })).data;
    const task = (await until(() => s.out("wakes")[0], 30_000, "the main ticket's create call")).data;
    expect(task).toMatchObject({ tool: true, parentId: main.id });
    const wake = (summary: string) => until(async () => s.runs("wakes").map((r) => r.prompt ?? "").flatMap((p) => p.split("\n")).find((l) => l.startsWith("- finished:") && l.includes(summary)), 30_000, `the wake that says "${summary}"`);
    const line = await wake("Built it.");
    expect(line).toContain(task.id);
    expect(line).toEndWith("; noticed but left alone: 1) Fix the clock: It shows UTC, not local time. 2) Split the settings page");
    // The task was told where they go; it has no card that offers them.
    const told = s.runs("task")[0]!;
    expect(`${told.prompt}\n${told.args.join("\n")}`).toContain("your parent gets them with your result");

    // A second run that leaves none: the ticket keeps the first run's, the update doesn't repeat them.
    await until(async () => { const m = await view(d, SLUG, main.id); return m.runCount >= 2 && !m.running; }, 20_000, "the wake to end");
    expect((await d.api("PATCH", `${T}/${task.id}`, { status: "ready" })).status).toBe(200);
    expect(await wake("Built the rest.")).not.toContain("noticed but left alone");
    expect((await view(d, SLUG, task.id)).ideas).toHaveLength(2);
  }, 90_000);
});
