// Outside-in contract: "Ideas Claude didn't act on" (`ideas` and `ideaCards` on a ticket, from the result line's
// `ideas`). A run's ideas are kept with ids; the user makes one into a Backlog ticket or dismisses it (user only, once
// each). See contracts/schemas/ticket.schema.json and contracts/api.md (idea-cards).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled } from "./runs";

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

  test("a run without ideas writes none", async () => {
    const r = await d.api("POST", T, { title: "Plain", body: `Do it. ${s.set("plain", [{ summary: "Done.", tryIt: "x" }])}`, status: "ready", mode: "auto" });
    const v = await settled(d, SLUG, r.data.id, (x) => x.runCount === 1);
    expect(v.ideas).toBeUndefined();
  });
});
