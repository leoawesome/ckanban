// Outside-in contract: the user's way of working on a ticket (`wayOfWorking`, from the result line's `way`) and the
// one offer to save it as a snippet (`snippetOffer`, the propose_snippet tool). See contracts/api.md (snippet-offer)
// and contracts/schemas/ticket.schema.json.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { startMcp } from "./mcp";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "steps";
const T = `/api/profiles/${SLUG}/tickets`;
const WAY = "Go through the app part by part, let tasks fix what is found, stop after 3 clean rounds";
let n = 0;

/** A finished ticket whose runs end with these ways of working (none: a plain result). */
async function finished(title: string, ways: (string | undefined)[] = [WAY]): Promise<any> {
  const script = s.set(`s${++n}`, ways.map((way) => ({ summary: "Done.", tryIt: "x", ...(way ? { way } : {}) })));
  const r = await d.api("POST", T, { title, body: `Do it. ${script}`, status: "ready", mode: "auto" });
  expect(r.status).toBe(201);
  return settled(d, SLUG, r.data.id, (x) => x.runCount === 1);
}
const get = async (id: string) => (await d.api("GET", `${T}/${id}`)).data;
const asRun = (id: string) => ({ "x-ckanban-run": `${SLUG}/${id}` });
const post = (id: string, body: object, as = id) => d.api("POST", `${T}/${id}/snippet-offer`, body, asRun(as));
const answer = (id: string, body: object) => phone(d, "PUT", `${T}/${id}/snippet-offer`, body);
async function offered(id: string, earlierTicket: string, name: string, steps: string) {
  const look = await post(id, { steps });
  expect(look.status).toBe(200);
  return post(id, { steps, name, earlierTicket, checked: look.data.code });
}
const snippets = async (name: string) => (await d.api("GET", "/api/snippets")).data.filter((x: any) => x.name === name);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-steps-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Steps", path: d.project })).status).toBe(201);
  writeRemoteJson(d.home, true);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

describe("save these steps", () => {
  test("a run's way of working is kept, and a later result without one leaves it", async () => {
    const a = await finished("Uiux improvement", [WAY, undefined]);
    expect(a.wayOfWorking).toBe(WAY);
    expect((await phone(d, "POST", `${T}/${a.id}/chat`, { text: "And the header?" })).status).toBeLessThan(300);
    const later = await settled(d, SLUG, a.id, (x) => x.runCount === 2);
    expect(later.wayOfWorking).toBe(WAY);
    expect((await finished("Fix the login", [undefined])).wayOfWorking).toBeUndefined();
  }, 60_000);

  test("one offer per ticket: looked at first, checked, shown after the finishing reply, saved once", async () => {
    const earlier = await finished("Improve the pages");
    const t = await finished("Improve Schedules page", [WAY, WAY]);
    const steps = "Check one page at a time.\nStop after 3 clean rounds.";

    const look = await post(t.id, { steps });
    expect(look.status).toBe(200);
    expect(look.data.earlier).toContainEqual({ id: earlier.id, title: "Improve the pages", createdAt: earlier.createdAt, way: WAY });
    expect(look.data.earlier.map((x: any) => x.id)).not.toContain(t.id);
    expect(look.data.snippets.map((x: any) => x.name)).toContain("land-it");
    expect((await get(t.id)).snippetOffer).toBeUndefined();

    const offer = { steps, name: "page-rounds", earlierTicket: earlier.id, checked: look.data.code };
    expect((await post(t.id, { ...offer, earlierTicket: t.id })).status).toBe(400);
    expect((await post(t.id, { ...offer, earlierTicket: "t_nope" })).status).toBe(404);
    expect((await post(t.id, { ...offer, checked: "x" })).status).toBe(409);
    expect((await post(t.id, { ...offer, name: "land-it" })).status).toBe(409);
    expect((await post(t.id, { ...offer, name: "Bad name" })).status).toBe(400);
    expect((await post(t.id, offer, earlier.id)).status).toBe(403);

    // Two calls at once keep one offer.
    const both = await Promise.all([post(t.id, offer), post(t.id, { ...offer, name: "other-rounds" })]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409]);
    const made = both.find((x) => x.status === 201)!.data;
    expect(made).toMatchObject({ state: "open", text: steps, earlierId: earlier.id, earlierTitle: "Improve the pages", earlierAt: earlier.createdAt });
    expect((await post(t.id, { steps })).status).toBe(409);
    expect((await get(t.id)).snippetOffer.at).toBeUndefined();

    // It shows once a run ends done, and doesn't ask for the user.
    const before = (await get(t.id)).attention;
    await phone(d, "POST", `${T}/${t.id}/chat`, { text: "Go on." });
    const shown = await settled(d, SLUG, t.id, (x) => x.runCount === 2);
    expect(shown.snippetOffer.at).toBeString();
    expect(shown.attention?.kind).toBe(before?.kind);
    const done = await phone(d, "PATCH", `${T}/${t.id}`, { status: "done" });
    expect([done.status, done.data.status, done.data.attention]).toEqual([200, "done", null]);

    // Only the user answers. Two presses, or two windows, make one snippet.
    expect((await d.api("PUT", `${T}/${t.id}/snippet-offer`, { state: "saved" }, asRun(t.id))).status).toBe(403);
    expect((await answer(t.id, { state: "maybe" })).status).toBe(400);
    const saved = await Promise.all([answer(t.id, { state: "saved" }), answer(t.id, { state: "saved" })]);
    expect(saved.map((x) => x.status)).toEqual([200, 200]);
    const list = await snippets(made.name);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ scope: "global", text: steps });
    expect((await get(t.id)).snippetOffer).toMatchObject({ state: "saved", name: made.name, snippetId: list[0].id });
    expect((await answer(t.id, { state: "dismissed" })).status).toBe(409);

    // A snippet with these steps now exists: no other ticket offers them.
    const next = await finished("Improve Settings");
    expect((await offered(next.id, earlier.id, "again", steps)).status).toBe(409);
  }, 90_000);

  test("a name taken meanwhile keeps the offer open, and another name saves it", async () => {
    const earlier = await finished("Walk the docs", ["Read the docs page by page until two clean passes"]);
    const t = await finished("Walk the help", ["Read the help page by page until two clean passes"]);
    expect((await offered(t.id, earlier.id, "read-in-passes", "Read page by page.\nStop after 2 clean passes.")).status).toBe(201);
    expect((await phone(d, "POST", "/api/snippets", { name: "read-in-passes", text: "mine", scope: "global" })).status).toBe(201);
    const taken = await answer(t.id, { state: "saved" });
    expect([taken.status, taken.data.error]).toEqual([409, "@read-in-passes already exists on all boards"]);
    expect((await get(t.id)).snippetOffer.state).toBe("open");
    const other = await answer(t.id, { state: "saved", name: "@help-passes" });
    expect(other.data.snippetOffer).toMatchObject({ state: "saved", name: "help-passes" });
    expect(await snippets("read-in-passes")).toMatchObject([{ text: "mine" }]);
    expect(await snippets("help-passes")).toHaveLength(1);
  }, 60_000);

  test("Not now is for good: the same way of working isn't offered again", async () => {
    const way = "Draft three versions, let me pick, then polish the pick";
    const a = await finished("Write the intro", [way]);
    const b = await finished("Write the outro", [way]);
    const steps = "Draft three versions.\nThe user picks one.\nPolish the pick.";
    expect((await offered(b.id, a.id, "three-drafts", steps)).status).toBe(201);
    expect((await answer(b.id, { state: "dismissed" })).data.snippetOffer.state).toBe("dismissed");
    expect((await answer(b.id, { state: "dismissed" })).status).toBe(200);
    expect((await answer(b.id, { state: "saved" })).status).toBe(409);
    expect(await snippets("three-drafts")).toHaveLength(0);
    const file = JSON.parse(readFileSync(join(d.home, "snippet-declines.json"), "utf8"));
    expect(file).toEqual([{ board: SLUG, ticketId: b.id, earlierId: a.id, name: "three-drafts", text: steps, at: expect.any(String) }]);

    const c = await finished("Write the summary", [way]);
    const look = await post(c.id, { steps });
    expect(look.data.declined).toEqual([{ name: "three-drafts", text: steps }]);
    // The tickets that offer came from are no longer listed, and offering from them in other words is refused.
    expect(look.data.earlier.map((x: any) => x.id)).not.toContain(a.id);
    for (const [from, words] of [[a.id, "Three drafts, then polish."], [b.id, "Three drafts, then polish."]]) {
      expect((await offered(c.id, from, "drafts", words)).status).toBe(409);
    }
    expect((await get(c.id)).snippetOffer).toBeUndefined();
  }, 60_000);

  test("steps that already are a snippet for all boards are never saved twice", async () => {
    const earlier = await finished("Sort the photos", ["Sort them by month, then ask me about the doubles"]);
    const steps = "Sort by month.\nAsk about doubles.";
    const [a, b, c] = [await finished("Sort the videos"), await finished("Sort the songs"), await finished("Sort the books")];
    // Three open offers for the same steps, made before any of them was saved.
    for (const [t, name] of [[a, "sort-a"], [b, "sort-b"], [c, "sort-c"]] as const) {
      expect((await offered(t.id, earlier.id, name, steps)).status).toBe(201);
    }
    const all = async () => (await d.api("GET", "/api/snippets")).data.filter((x: any) => x.text === steps);
    const [first] = [(await answer(a.id, { state: "saved" })).data.snippetOffer];
    // The second one, also under a name typed on the card, uses the snippet that exists and names it.
    const second = await answer(b.id, { state: "saved", name: "my-sorting" });
    expect(second.status).toBe(200);
    expect(second.data.snippetOffer).toMatchObject({ state: "saved", name: "sort-a", snippetId: first.snippetId });
    expect(await all()).toHaveLength(1);
    // Not now hides the offer and is remembered, and leaves the snippet: the user may be using it.
    expect((await answer(c.id, { state: "dismissed" })).data.snippetOffer.state).toBe("dismissed");
    expect(await all()).toMatchObject([{ name: "sort-a" }]);
  }, 90_000);

  test("Not now keeps a copy of a turned-down list it can't read", async () => {
    const file = join(d.home, "snippet-declines.json");
    const earlier = await finished("Water the plants", ["Water them one by one, photo after each"]);
    const t = await finished("Water the garden");
    expect((await offered(t.id, earlier.id, "water-all", "Water one by one.")).status).toBe(201);
    const damaged = '[{"board": "steps", "name": "an-old-one", ';
    writeFileSync(file, damaged);
    expect((await answer(t.id, { state: "dismissed" })).data.snippetOffer.state).toBe("dismissed");
    const copies = readdirSync(d.home).filter((f) => f.startsWith("snippet-declines.unreadable-"));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(d.home, copies[0]!), "utf8")).toBe(damaged);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject([{ ticketId: t.id, name: "water-all" }]);
  }, 60_000);

  test("the propose_snippet tool lists, then offers, and works only on its own ticket", async () => {
    const way = "Ship one small change a day and ask me only when a test fails";
    const a = await finished("Tidy the menu", [way]);
    const t = await finished("Tidy the footer", [way]);
    const run = await startMcp(d, { env: { CKANBAN_TICKET: `${SLUG}/${t.id}` } });
    const user = await startMcp(d);
    try {
      const steps = "Ship one small change a day.\nAsk only when a test fails.";
      const look = await run.call("propose_snippet", { steps, profile: SLUG });
      expect(look.text).toContain("Nothing is saved or shown yet.");
      expect(look.text).toContain(`- ${a.id} "Tidy the menu" (${a.createdAt.slice(0, 10)}): ${way}`);
      expect(look.text).toContain("- @land-it: Land it.");
      const code = /checked "([0-9a-f]+)"/.exec(look.text)![1];
      const made = await run.call("propose_snippet", { steps, name: "small-steps", earlierTicket: a.id, checked: code, profile: SLUG });
      expect(made.text).toStartWith("Offered @small-steps:");
      expect((await get(t.id)).snippetOffer.name).toBe("small-steps");
      const again = await run.call("propose_snippet", { steps, profile: SLUG });
      expect(again.text).toContain("already had its one offer");
      expect((await user.call("propose_snippet", { steps, profile: SLUG })).text).toBe("propose_snippet works inside a board run or ticket chat, on its own ticket");
    } finally {
      await run.close();
      await user.close();
    }
  }, 60_000);
});
