/** Suggested work: the few ideas a night of Dreaming finds, checks and offers (contracts/api.md, "Suggested work"). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type Daemon, until } from "./daemon";
import { readJsonl } from "./files";

const PICK = "You look after the ideas of a board", CHECK = "You check ideas before a person sees them", DOUBT = "You are the last check before", FOUND = "YOU LOOKED THINGS UP";
const FIND = "You look after a board";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;

describe("dreaming: suggested work", () => {
  let d: Daemon;
  let root = "";
  const at = (n: string) => join(root, n);
  const T = "/api/profiles/shop/tickets", S = "/api/dreaming/suggestions/shop";
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=Me", "-c", "user.email=me@x.y", ...args], { cwd: at("shop"), env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  const file = () => JSON.parse(readFileSync(join(d.home, "dreaming/suggest/shop.json"), "utf8"));
  const shown = async () => (await d.api("GET", S)).data;
  const ticket = (home: string, id: string, title: string, ideas: [string, string, string, number][], more = "") => {
    const dir = join(home, "profiles/shop/tickets", id);
    mkdirSync(dir, { recursive: true });
    const l = ideas.map(([id, title, why, hours]) => ({ id, title, why, at: ago(hours * HOUR) }));
    writeFileSync(join(dir, "ticket.md"), `---\nid: ${id}\ntitle: ${title}\nstatus: done\ncreatedAt: 2026-09-05T08:00:00.000Z\nupdatedAt: 2026-09-05T08:00:00.000Z\n${more}ideas: ${JSON.stringify(l)}\n---\nBody\n`);
  };
  type Answer = { match: string[]; text?: string; limit?: boolean };
  const answers = (l: Answer[]) => writeFileSync(at("answers.json"), JSON.stringify([...l, { match: [], text: JSON.stringify({ changes: [], tickets: [], habits: [] }) }]));
  const calls = (what: string) => readJsonl(d.env.FAKE_ARGS_FILE).filter((c) => c.side && c.args.join("\n").includes(what));
  const night = async () => {
    expect((await d.api("POST", "/api/dreaming/run", {})).status).toBe(202);
    return (await until(async () => !(await d.api("GET", "/api/dreaming")).data.running && (await d.api("GET", "/api/dreaming/days/latest")).data, 30_000, "the night's end")).nights.at(-1);
  };
  const offer = (id: string, title: string, quote: string, path = "src/cart.ts") => ({ id, is: "offer", title, why: `${title}, today it doesn't.`, size: "Small", met: "Seen every day.", proof: [{ path, quote }], note: `Seen in ${path}.` });
  const pick = (...l: string[]): Answer => ({ match: [PICK], text: JSON.stringify({ pick: l }) });
  const check = (...ideas: object[]): Answer => ({ match: [CHECK], text: JSON.stringify({ ideas }) });
  const doubt = (...l: boolean[]): Answer => ({ match: [DOUBT], text: JSON.stringify({ ideas: l.map((ok, i) => ({ id: `c${i + 1}`, ok, why: "." })) }) });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "ck-suggest-"));
    mkdirSync(at("shop/src"), { recursive: true });
    writeFileSync(at("shop/src/cart.ts"), "export const LIMIT = 40;\nexport function price(n) { return n * 2; }\nexport function undoRemove() { return true; }\n");
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "Cart");
    d = await startDaemon({
      env: { FAKE_SIDE_JSON: "1", FAKE_SIDE_FILE: at("answers.json"), FAKE_ARGS_SIDE: "1", CKANBAN_TICK_MS: "200" },
      before({ home }) {
        mkdirSync(join(home, "profiles/shop"), { recursive: true });
        writeFileSync(join(home, "profiles/shop/profile.json"), JSON.stringify({ name: "Shop", slug: "shop", path: at("shop"), baseBranch: "main", createdAt: "2026-09-01T08:00:00.000Z" }));
        ticket(home, "t_20260905_aaaa", "Bigger cart", [["i1", "Raise the cart limit", "It stops at 40 cakes.", 5], ["i2", "Undo for a removed cake", "Nothing brings it back.", 6], ["i3", "Rename price", "Bad name.", 7]]);
        ticket(home, "t_20260905_bbbb", "Task of a feature", [["i4", "Prices with two decimals", "They show as 4 today.", 8], ["i5", "Colder colours", "Nicer.", 9]], "tool: true\n");
      },
    });
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
    rmSync(root, { recursive: true, force: true });
  }, 30_000);

  test("off at first: no idea is looked at and nothing shows", async () => {
    expect(await shown()).toEqual({ on: false, items: [], started: 0, offered: 0, since: null });
    expect((await d.api("GET", "/api/dreaming/suggestions/nope")).status).toBe(404);
    expect((await d.api("PATCH", "/api/dreaming", { suggest: { shop: 1 } })).status).toBe(400);
    expect((await d.api("PATCH", "/api/dreaming", { suggest: { nope: true } })).status).toBe(404);
    expect(existsSync(join(d.home, "dreaming/suggest"))).toBe(false);
  });

  test("alone, without Dreaming's normal work, it offers only what both checks let through", async () => {
    const r = await d.api("PATCH", "/api/dreaming", { suggest: { shop: true } });
    expect(r.data.settings.boards[0]).toMatchObject({ on: false, suggest: true });
    expect(r.data.nextAt).not.toBe(null);
    // i2 is built already (its check says so), i3's line isn't in the project, i5 is doubted.
    answers([
      pick("n1", "n2", "n3", "n4", "n5"),
      { match: [CHECK, FOUND], text: check(offer("c1", "The cart holds more cakes", "1: export const LIMIT = 40;"), { id: "c2", is: "done", note: "undoRemove does it." }, offer("c3", "A better name", "function cost(n)"), offer("c4", "Prices show their cents", "export function price(n) { return n * 2; }"), offer("c5", "Colder colours", "export const LIMIT = 40;")).text },
      { match: [CHECK], text: JSON.stringify({ lookUp: [{ read: "src/cart.ts" }] }) },
      doubt(true, true, false),
    ]);
    const n = await night();
    expect(n).toMatchObject({ state: "idle", error: null, messages: 0, suggestions: { boards: 1, offered: 2, error: null } });
    expect(n.costUsd).toBe(null);
    expect(n.suggestions.costUsd).toBeGreaterThan(0);
    expect(calls(FIND)).toHaveLength(0);
    // Titles only for the pick; the task's ideas are among them.
    const asked = calls(PICK)[0].prompt;
    expect(asked).toContain("[n4]");
    expect(asked).toContain("Prices with two decimals");
    expect(asked).not.toContain("It stops at 40 cakes.");
    const v = await shown();
    expect(v).toMatchObject({ on: true, started: 0, offered: 2 });
    expect(v.items.map((i: any) => i.title)).toEqual(["The cart holds more cakes", "Prices show their cents"]);
    expect(v.items[1]).toMatchObject({ id: "i4", size: "Small", why: "Prices show their cents, today it doesn't.", from: { ticketId: "t_20260905_bbbb", title: "Task of a feature" } });
    // Nothing on the tickets changed, and no card was made.
    expect((await d.api("GET", `${T}/t_20260905_aaaa`)).data.ideaCards ?? {}).toEqual({});
    expect(readdirSync(join(d.home, "profiles/shop/tickets")).filter((x) => x.startsWith("t_"))).toHaveLength(2);
    // What the nights used counts both.
    expect((await d.api("GET", "/api/dreaming")).data.used).toMatchObject({ nights: 1, ai: "Claude" });
  }, 40_000);

  test("Start makes a Planning card and marks the idea on its own ticket, a task's too; Undo takes both back", async () => {
    const r = await d.api("POST", `${S}/i4/start`, {});
    expect(r.status).toBe(200);
    expect(r.data.items.map((i: any) => i.id)).toEqual(["i1"]);
    expect(r.data).toMatchObject({ started: 1, offered: 2 });
    const id = r.data.ticketId;
    const card = (await d.api("GET", `${T}/${id}`)).data;
    expect(card).toMatchObject({ status: "planning", title: "Prices show their cents" });
    for (const x of ["today it doesn't", "Prices with two decimals", "They show as 4 today.", "Seen in src/cart.ts.", "t_20260905_bbbb"]) expect(card.body).toContain(x);
    expect((await d.api("GET", `${T}/t_20260905_bbbb`)).data.ideaCards.i4).toMatchObject({ state: "ticket", ticketId: id });
    // A second tap makes no second card.
    expect((await d.api("POST", `${S}/i4/start`, {})).status).toBe(409);
    expect((await d.api("POST", `${S}/i4/no`, {})).status).toBe(409);
    const u = await d.api("POST", `${S}/i4/undo`, {});
    expect(u.data).toMatchObject({ started: 0, offered: 2 });
    expect(u.data.items.map((i: any) => i.id).sort()).toEqual(["i1", "i4"]);
    expect((await d.api("GET", `${T}/${id}`)).status).toBe(404);
    expect((await d.api("GET", `${T}/t_20260905_bbbb`)).data.ideaCards?.i4 ?? null).toBe(null);
    expect((await d.api("POST", `${S}/i4/undo`, {})).status).toBe(409);
  }, 30_000);

  test("two taps at once make one card", async () => {
    const two = await Promise.all([1, 2].map(() => d.api("POST", `${S}/i4/start`, {})));
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    const l = (await d.api("GET", T)).data as any[];
    expect(l.filter((t) => t.title === "Prices show their cents")).toHaveLength(1);
  });

  test("Not now is for good, with Undo; the next night can't offer it or the same words again", async () => {
    const no = await d.api("POST", `${S}/i1/no`, {});
    expect(no.data.items).toEqual([]);
    expect((await d.api("GET", `${T}/t_20260905_aaaa`)).data.ideaCards.i1.state).toBe("dismissed");
    expect((await d.api("POST", `${S}/i1/undo`, {})).data.items.map((i: any) => i.id)).toEqual(["i1"]);
    await d.api("POST", `${S}/i1/no`, {});
    ticket(d.home, "t_20260905_cccc", "Another", [["i6", "raise the cart limit.", "Again.", 1], ["i7", "Show the price early", "It comes late.", 1]]);
    await until(async () => (await d.api("GET", `${T}/t_20260905_cccc`)).status === 200, 10_000, "the new ticket");
    // The new ideas are newer than the last night's place.
    writeFileSync(join(d.home, "dreaming/suggest/shop.json"), JSON.stringify({ ...file(), until: ago(2 * HOUR) }));
    answers([pick("n1", "n2"), check(offer("c1", "The price shows at once", "return n * 2;")), doubt(true)]);
    expect((await night()).suggestions).toMatchObject({ offered: 1 });
    const asked = calls(PICK).at(-1).prompt;
    expect(asked).toContain("The cart holds more cakes");
    expect(asked).not.toContain("raise the cart limit.");
    expect(asked).not.toContain("[n2]");
    expect((await shown()).items.map((i: any) => i.id)).toEqual(["i7"]);
  }, 40_000);

  test("an idea answered on its own ticket leaves the board, and one built since goes the next night", async () => {
    const { ideaCards = {} } = (await d.api("GET", `${T}/t_20260905_cccc`)).data;
    expect(ideaCards.i7 ?? null).toBe(null);
    writeFileSync(at("shop/src/cart.ts"), "export const LIMIT = 40;\n");
    git("commit", "-qam", "Price at once");
    answers([check({ id: "c1", is: "done", note: "Built." })]);
    const n = calls(PICK).length;
    expect((await night()).suggestions).toMatchObject({ offered: 0, error: null });
    // Nothing new: only what shows was looked at.
    expect(calls(PICK).length).toBe(n);
    expect((await shown()).items).toEqual([]);
    expect(file().log.at(-1)).toMatchObject({ id: "i7", answer: "gone" });
    // It was built, so it doesn't count against the suggestions.
    expect((await shown())).toMatchObject({ started: 1, offered: 2 });
  }, 40_000);

  test("a night without AI answers offers nothing, says why, and starts at the same place again", async () => {
    ticket(d.home, "t_20260905_dddd", "Fourth", [["i8", "Faster checkout", "Slow.", 1]]);
    await until(async () => (await d.api("GET", `${T}/t_20260905_dddd`)).status === 200, 10_000, "the new ticket");
    writeFileSync(join(d.home, "dreaming/suggest/shop.json"), JSON.stringify({ ...file(), until: ago(2 * HOUR) }));
    const before = file().until;
    answers([pick("n1"), { match: [CHECK], text: "no idea" }]);
    const n = await night();
    // The normal work wasn't touched by it.
    expect(n).toMatchObject({ state: "idle", error: null, suggestions: { offered: 0, error: { code: "failed" } } });
    expect(file().until).toBe(before);
    expect((await shown()).items).toEqual([]);
  }, 40_000);

  test("both checks see what other tickets' reports say about an idea, never a key, a link or another file", async () => {
    const dir = join(d.home, "profiles/shop/tickets/t_20260905_bbbb/outputs"), key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.md"), `# Round 2\n| dddd | Checkout faster on slow lines, token ${key} | no | nobody has met it |\n| aaaa | Something else |\n`);
    writeFileSync(join(dir, "raw.txt"), "dddd: a faster checkout on slow lines, raw words\n");
    writeFileSync(at("outside.md"), "dddd: a faster checkout on slow lines, outside words\n");
    symlinkSync(at("outside.md"), join(dir, "link.md"));
    ticket(d.home, "t_20260905_bbbb", "Task of a feature", [], `tool: true\n`);
    writeFileSync(join(d.home, "profiles/shop/tickets/t_20260905_bbbb/ticket.md"), readFileSync(join(d.home, "profiles/shop/tickets/t_20260905_bbbb/ticket.md"), "utf8").replace(/updatedAt: .*/, `updatedAt: ${ago(0)}`));
    ticket(d.home, "t_20260905_dddd", "Fourth", [["i8", "Faster checkout", "Checkout is slow on slow lines.", 1]]);
    writeFileSync(join(d.home, "dreaming/suggest/shop.json"), JSON.stringify({ ...file(), until: ago(2 * HOUR) }));
    await until(async () => (await d.api("GET", `${T}/t_20260905_dddd`)).data.ideas?.[0]?.why.startsWith("Checkout"), 10_000, "the changed ticket");
    answers([pick("n1"), { match: [CHECK, FOUND], text: check(offer("c1", "Checkout is faster", "export const LIMIT = 40;")).text }, { match: [CHECK], text: JSON.stringify({ lookUp: [{ reports: "checkout lines" }] }) }, doubt(false)]);
    expect((await night()).suggestions).toMatchObject({ offered: 0, error: null });
    const [first, second] = calls(CHECK).slice(-2).map((c) => c.prompt), last = calls(DOUBT).at(-1).prompt;
    for (const p of [first, last]) {
      expect(p).toContain("Other tickets wrote");
      expect(p).toContain("nobody has met it");
    }
    expect(second.match(/nobody has met it/g)).toHaveLength(2);
    for (const p of [first, second, last]) for (const x of [key, "raw words", "outside words", "Something else"]) expect(p).not.toContain(x);
  }, 40_000);

  test("switched off, nothing shows and no night comes", async () => {
    const r = await d.api("PATCH", "/api/dreaming", { suggest: { shop: false } });
    expect(r.data.nextAt).toBe(null);
    expect(await shown()).toMatchObject({ on: false, items: [] });
    expect((await d.api("POST", "/api/dreaming/run", {})).status).toBe(400);
  });
});
