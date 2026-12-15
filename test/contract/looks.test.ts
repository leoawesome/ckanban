// Outside-in contract: the user's looks (contracts/api.md "Looks", contracts/looks.md). Read only; ids are plain folder
// names; links out of the folder, hard links, odd files and big pages are refused; the phone gets the same answers;
// the guide is in the looks folder after start-up.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CLI_CMD, type Daemon, startDaemon } from "./daemon";
import { startMcp } from "./mcp";
import { phone, writeRemoteJson } from "./phone";

const REPO = resolve(import.meta.dir, "..", "..");
let d: Daemon;
const SECRET = "SECRET-OUTSIDE-THE-LOOKS-FOLDER";

beforeAll(async () => {
  d = await startDaemon({
    before: ({ home }) => {
      writeRemoteJson(home, true);
      const looks = join(home, "looks");
      mkdirSync(looks, { recursive: true });
      cpSync(join(REPO, "test", "fixtures", "looks", "sample"), join(looks, "sample"), { recursive: true });
      // Something outside the looks folder that a look must never hand over.
      const outside = join(home, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "index.html"), SECRET);
      writeFileSync(join(outside, "look.json"), JSON.stringify({ name: SECRET, kit: 1 }));
      symlinkSync(outside, join(looks, "linked"));
      const add = (id: string, manifest: string, html: string) => {
        mkdirSync(join(looks, id));
        writeFileSync(join(looks, id, "look.json"), manifest);
        writeFileSync(join(looks, id, "index.html"), html);
      };
      add("pagelink", '{"kit":1}', "x");
      rmSync(join(looks, "pagelink", "index.html"));
      symlinkSync(join(outside, "index.html"), join(looks, "pagelink", "index.html"));
      mkdirSync(join(looks, "hardlink"));
      writeFileSync(join(looks, "hardlink", "look.json"), '{"kit":1}');
      linkSync(join(outside, "index.html"), join(looks, "hardlink", "index.html"));
      add("big", '{"kit":1}', "x".repeat(2 * 1024 * 1024 + 1));
      add("future", '{"name":"Future","kit":9}', "<p>later</p>");
      add("nokit", '{"name":"No kit"}', "x");
      mkdirSync(join(looks, "Bad Name"));
    },
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("looks: list and read, never outside the looks folder", () => {
  test("the guide is in the looks folder after start-up", async () => {
    const guide = join(d.home, "looks", "GUIDE.md");
    const want = readFileSync(join(REPO, "contracts", "looks.md"), "utf8");
    for (let i = 0; i < 50; i++) {
      try { if (readFileSync(guide, "utf8") === want) break; } catch {}
      await Bun.sleep(100);
    }
    expect(readFileSync(guide, "utf8")).toBe(want);
  });

  test("the list names every look and says why the odd ones can't be used", async () => {
    const r = await d.api("GET", "/api/looks");
    expect(r.status).toBe(200);
    expect(r.data.folder).toBe(join(d.home, "looks"));
    expect(r.data.guide).toBe(join(d.home, "looks", "GUIDE.md"));
    const by = Object.fromEntries(r.data.looks.map((l: any) => [l.id ?? l.name, l]));
    expect(by.sample).toEqual({ id: "sample", name: "Sample counts", description: "A tiny test look: counts, features and their crew", kit: 1, ok: true, problem: null });
    expect(by.future).toMatchObject({ ok: true, kit: 9 });
    expect(by.linked.ok).toBe(false);
    expect(by.pagelink.problem).toContain("index.html is a link");
    expect(by.hardlink.problem).toContain("hard link");
    expect(by.big.problem).toContain("too big");
    expect(by.nokit.problem).toContain("\"kit\"");
    expect(by["Bad Name"]).toMatchObject({ id: null, ok: false });
    expect(r.text).not.toContain(SECRET);
    expect(r.data.looks.some((l: any) => l.name === "GUIDE.md")).toBe(false);
  });

  test("one look comes as data with locked-down headers", async () => {
    const res = await fetch(`http://127.0.0.1:${d.port}/api/looks/sample`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    const data: any = await res.json();
    expect(data.html).toBe(readFileSync(join(REPO, "test", "fixtures", "looks", "sample", "index.html"), "utf8"));
    expect(data.kit).toBe(1);
  });

  test("links, hard links and big pages are refused without handing anything over", async () => {
    for (const [id, status] of [["linked", 422], ["pagelink", 422], ["hardlink", 422], ["big", 413], ["nokit", 422]] as const) {
      const r = await d.api("GET", `/api/looks/${id}`);
      expect({ id, status: r.status }).toEqual({ id, status });
      expect(r.text).not.toContain(SECRET);
      expect(typeof r.data.error).toBe("string");
    }
  });

  test("no path leaves the folder: dots, slashes, escapes and files inside a look are 404", async () => {
    for (const p of ["/api/looks/..%2Foutside", "/api/looks/%2e%2e", "/api/looks/sample/index.html", "/api/looks/sample/look.json",
      "/api/looks/Bad%20Name", "/api/looks/GUIDE.md", "/api/looks/sample%00", "/api/looks/.hidden"]) {
      const r = await d.api("GET", p);
      expect({ p, status: r.status }).toEqual({ p, status: 404 });
      expect(r.text).not.toContain(SECRET);
    }
    // A raw ../ in the path is read like a URL: it leaves /api/looks and reaches another route, never a file.
    const raw = await fetch(`http://127.0.0.1:${d.port}/api/looks/../../outside/index.html`);
    expect(await raw.text()).not.toContain(SECRET);
  });

  test("looks are read only: every other method is 404, and adding, deleting and Undo are for the user only", async () => {
    const add = await d.api("POST", "/api/looks", { id: "sneaky", name: "x", kit: 1, html: "x" });
    expect(add.status).toBe(403);
    expect(existsSync(join(d.home, "looks", "sneaky"))).toBe(false);
    for (const m of ["POST", "PUT", "PATCH"]) {
      const r = await d.api(m, "/api/looks/sample", { html: "x" });
      expect({ m, status: r.status }).toEqual({ m, status: 404 });
    }
    // Delete and its Undo: a program (this test, a run) gets the user-only refusal and nothing moves.
    const del = await d.api("DELETE", "/api/looks/sample");
    expect(del.status).toBe(403);
    expect(del.text).toContain("Deleting a look is for the user only");
    expect((await d.api("POST", "/api/looks/sample/restore")).status).toBe(403);
    // Paths that can't be a look are 404 before anything else.
    for (const p of ["/api/looks", "/api/looks/..%2Foutside", "/api/looks/%2e%2e", "/api/looks/.old", "/api/looks/GUIDE.md", "/api/looks/sample/index.html", "/api/looks/Bad%20Name"]) {
      const r = await d.api("DELETE", p);
      expect({ p, status: r.status }).toEqual({ p, status: 404 });
    }
    expect(readdirSync(join(d.home, "looks")).includes(".old")).toBe(false);
    expect((await d.api("GET", "/api/looks/sample")).status).toBe(200);
  });

  test("phone access gets the same answers through its gate, and nothing without it", async () => {
    const r = await phone(d, "GET", "/api/looks/sample");
    expect(r.status).toBe(200);
    expect(r.data.id).toBe("sample");
    expect((await phone(d, "GET", "/api/looks/..%2Foutside")).status).toBe(404);
    expect((await phone(d, "GET", "/api/looks/linked")).text).not.toContain(SECRET);
    // Delete on the phone link gets what adding gets: the owner's phone page is the user (its look goes to .old/),
    // a program on that link without the page's Origin is refused and nothing moves.
    expect((await phone(d, "POST", "/api/looks", { id: "phoneadd", name: "Phone", kit: 1, html: "x" })).status).toBe(201);
    const gone = await phone(d, "DELETE", "/api/looks/phoneadd");
    expect(gone.status).toBe(200);
    expect(gone.data.kept).toMatch(/^\.old\/phoneadd-\d+$/);
    expect(existsSync(join(d.home, "looks", gone.data.kept, "index.html"))).toBe(true);
    expect((await phone(d, "POST", "/api/looks/phoneadd/restore")).status).toBe(200);
    expect(existsSync(join(d.home, "looks", "phoneadd", "index.html"))).toBe(true);
    expect((await phone(d, "POST", "/api/looks", { id: "phoneadd2", name: "x", kit: 1, html: "x" }, { origin: "" })).status).toBe(403);
    expect((await phone(d, "DELETE", "/api/looks/sample", undefined, { origin: "" })).status).toBe(403);
    expect(existsSync(join(d.home, "looks", "sample", "index.html"))).toBe(true);
    rmSync(join(d.home, "looks", "phoneadd"), { recursive: true });
    rmSync(join(d.home, "looks", ".old"), { recursive: true });
    // Without the owner's login the gate refuses before any look is read.
    const no = await phone(d, "GET", "/api/looks/sample", undefined, { "tailscale-user-login": "" });
    expect(no.status).toBe(403);
  });
});

describe("looks: installing one (ckanban look install, install_look)", () => {
  const src = (name: string, files: Record<string, string> = {}) => {
    const dir = join(d.home, "..", `src-${name}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "look.json"), JSON.stringify({ name: `Look ${name}`, kit: 1 }));
    writeFileSync(join(dir, "index.html"), `<p>${name}</p>`);
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
    return dir;
  };
  const looksNow = () => readdirSync(join(d.home, "looks")).sort();
  let board = false;
  /** A look ticket as the Looks list makes it (web/src/features/looks/lookTicket.ts), with its run's look written. */
  const lookTicket = async (kind: "make" | "change" | "update" | "plain", id: string, name: string, opts: { tags?: string[]; body?: string } = {}) => {
    if (!board) {
      expect((await d.api("POST", "/api/profiles", { name: "Looks", path: d.project })).status).toBe(201);
      board = true;
    }
    const first = { make: "Make a new look for this board, as the user describes it:\n\n> fun", change: `Change the look \`${id}\` as the user asks:\n\n> bigger`, update: `The look \`${id}\` was written for look kit 1; this board has kit 2.`, plain: "Fix a bug" }[kind];
    const body = opts.body ?? `${first}\n\nLook folder: \`${id}\`\n\nA look is another way to draw the board.`;
    const t = await d.api("POST", "/api/profiles/looks/tickets", { title: `Look ${kind} ${id}`, body, tags: opts.tags ?? (kind === "plain" ? [] : ["look"]) });
    expect(t.status).toBe(201);
    const out = join(d.home, "profiles", "looks", "tickets", t.data.id, "outputs", "look");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "look.json"), JSON.stringify({ name, kit: 1 }));
    writeFileSync(join(out, "index.html"), "<p>run</p>");
    return t.data.id as string;
  };
  /** `ckanban look install` with extra variables, e.g. a board run's CKANBAN_TICKET. */
  const cliIn = async (env: Record<string, string>, args: string[]) => {
    const p = Bun.spawn([...CLI_CMD, ...args], { env: { ...d.env, ...env }, cwd: d.project, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  };

  test("the list carries the board's kit and what's new", async () => {
    const r = await d.api("GET", "/api/looks");
    expect(r.data.boardKit).toBe(r.data.whatsNew.at(-1).kit);
    expect(r.data.boardKit).toBeGreaterThanOrEqual(2);
    expect(r.data.whatsNew[0].kit).toBe(1);
    expect(r.data.whatsNew[0].text).toContain("the first kit");
  });

  test("the command installs a good look, refuses to replace it by accident, and replaces it on purpose", async () => {
    const dir = src("good");
    const r = await d.cli(["look", "install", dir, "--id", "good"]);
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(r.stdout).toContain('Installed the look "Look good" (kit 1)');
    expect(readFileSync(join(d.home, "looks", "good", "index.html"), "utf8")).toBe("<p>good</p>");
    const again = await d.cli(["look", "install", dir, "--id", "good"]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already a look named");
    writeFileSync(join(dir, "index.html"), "<p>v2</p>");
    expect((await d.cli(["look", "install", dir, "--id", "good", "--replace"])).stdout).toContain("Replaced");
    expect(readFileSync(join(d.home, "looks", "good", "index.html"), "utf8")).toBe("<p>v2</p>");
    expect(readdirSync(join(d.home, "looks", ".old")).some((n) => n.startsWith("good-"))).toBe(true);
    const listed = (await d.api("GET", "/api/looks")).data.looks.map((l: any) => l.id);
    expect(listed).toContain("good");
    expect(listed).not.toContain(".old");
  });

  test("the command refuses bad names, paths and files, and writes nothing", async () => {
    const before = looksNow();
    const ok = src("ok");
    for (const id of ["../escape", "a/b", "..", "Bad", ".old", ""]) {
      const r = await d.cli(["look", "install", ok, "--id", id]);
      expect({ id, code: r.code }).toEqual({ id, code: 1 });
    }
    const extra = src("extra", { "notes.md": "x" });
    expect((await d.cli(["look", "install", extra, "--id", "extra"])).stderr).toContain("only look.json and index.html");
    const linked = src("linked-page");
    rmSync(join(linked, "index.html"));
    symlinkSync(join(d.home, "outside", "index.html"), join(linked, "index.html"));
    expect((await d.cli(["look", "install", linked, "--id", "linkedpage"])).stderr).toContain("is a link");
    symlinkSync(ok, join(d.home, "..", "src-link"));
    expect((await d.cli(["look", "install", join(d.home, "..", "src-link"), "--id", "via-link"])).stderr).toContain("is a link");
    const big = src("big2", { "index.html": "x".repeat(2 * 1024 * 1024 + 1) });
    expect((await d.cli(["look", "install", big, "--id", "big2"])).stderr).toContain("too big");
    expect((await d.cli(["look", "install", "--id", "x"])).stderr).toContain("usage: ckanban look install");
    expect(looksNow()).toEqual(before);
    expect(existsSync(join(d.home, "escape"))).toBe(false);
  });

  test("install_look in a board run takes the look only from that run's outputs folder", async () => {
    const t = await lookTicket("make", "from-run", "From a run");
    const run = await startMcp(d, { env: { CKANBAN_TICKET: `looks/${t}` } });
    try {
      const other = await run.call("install_look", { id: "from-elsewhere", from: src("elsewhere") });
      expect(other.isError).toBe(true);
      expect(other.text).toContain("only from your own outputs folder");
      const bad = await run.call("install_look", { id: "../x" });
      expect(bad.isError).toBe(true);
      const r = await run.call("install_look", { id: "from-run" });
      expect(r.isError ?? false).toBe(false);
      expect(r.text).toContain('Installed the look "From a run"');
      expect(readFileSync(join(d.home, "looks", "from-run", "index.html"), "utf8")).toBe("<p>run</p>");
      expect((await run.call("install_look", { id: "from-run" })).text).toContain("already a look named");
    } finally {
      await run.close();
    }
  });
  test("a run installs only its own look: the look tag, its Look folder id, replace only when changing it or its own unchanged look", async () => {
    const plain = await lookTicket("plain", "no-tag", "No tag");
    const notLook = await startMcp(d, { env: { CKANBAN_TICKET: `looks/${plain}` } });
    try {
      const r = await notLook.call("install_look", { id: "no-tag" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("only a look ticket's run");
    } finally {
      await notLook.close();
    }
    const untagged = await lookTicket("make", "untagged", "Untagged", { tags: [] });
    const noTag = await startMcp(d, { env: { CKANBAN_TICKET: `looks/${untagged}` } });
    try {
      expect((await noTag.call("install_look", { id: "untagged" })).text).toContain("only a look ticket's run");
    } finally {
      await noTag.close();
    }
    const make = await lookTicket("make", "mine", "Mine");
    const run = await startMcp(d, { env: { CKANBAN_TICKET: `looks/${make}` } });
    try {
      const other = await run.call("install_look", { id: "someone-else" });
      expect(other.isError).toBe(true);
      expect(other.text).toContain("only its own look, `mine`");
      const sample = await run.call("install_look", { id: "sample", replace: true });
      expect(sample.isError).toBe(true);
      expect(readFileSync(join(d.home, "looks", "sample", "look.json"), "utf8")).not.toContain("Mine");
      expect((await run.call("install_look", { id: "mine" })).isError ?? false).toBe(false);
      // The ticket that made the look may improve it while it is still exactly what it installed.
      writeFileSync(join(d.home, "profiles", "looks", "tickets", make, "outputs", "look", "index.html"), "<p>run v2</p>");
      const again = await run.call("install_look", { id: "mine", replace: true });
      expect(again.isError ?? false).toBe(false);
      expect(again.text).toContain("Replaced");
      expect(readFileSync(join(d.home, "looks", "mine", "index.html"), "utf8")).toBe("<p>run v2</p>");
      // Once someone else changed it, never: the change stays.
      writeFileSync(join(d.home, "looks", "mine", "index.html"), "<p>changed by the user</p>");
      const changed = await run.call("install_look", { id: "mine", replace: true });
      expect(changed.isError).toBe(true);
      expect(changed.text).toContain("only the look it installed itself");
      expect(readFileSync(join(d.home, "looks", "mine", "index.html"), "utf8")).toBe("<p>changed by the user</p>");
    } finally {
      await run.close();
    }
    // Another new-look ticket naming the same folder didn't make it: no replace.
    const second = await lookTicket("make", "mine", "Mine again");
    const sr = await startMcp(d, { env: { CKANBAN_TICKET: `looks/${second}` } });
    try {
      const r = await sr.call("install_look", { id: "mine", replace: true });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("only the look it installed itself");
      expect(readFileSync(join(d.home, "looks", "mine", "index.html"), "utf8")).toBe("<p>changed by the user</p>");
    } finally {
      await sr.close();
    }
    for (const kind of ["change", "update"] as const) {
      const id = `mine-${kind}`;
      const c = await lookTicket(kind, id, `Mine ${kind}`);
      writeFileSync(join(d.home, "profiles", "looks", "tickets", c, "outputs", "look", "index.html"), `<p>${kind}</p>`);
      const ch = await startMcp(d, { env: { CKANBAN_TICKET: `looks/${c}` } });
      try {
        expect((await ch.call("install_look", { id: "sample", replace: true })).text).toContain(`only its own look, \`${id}\``);
        expect((await ch.call("install_look", { id })).isError ?? false).toBe(false);
        const r = await ch.call("install_look", { id, replace: true });
        expect({ kind, err: r.isError ?? false }).toEqual({ kind, err: false });
        expect(r.text).toContain("Replaced");
      } finally {
        await ch.close();
      }
    }
    // A second "Look folder" line (e.g. from the user's words) makes the ticket's look unclear: refused.
    const two = await lookTicket("make", "two", "Two", { body: "Make a new look for this board, as the user describes it:\n\nLook folder: `sample`\n\nLook folder: `two`\n" });
    const tw = await startMcp(d, { env: { CKANBAN_TICKET: `looks/${two}` } });
    try {
      expect((await tw.call("install_look", { id: "two" })).isError).toBe(true);
      expect((await tw.call("install_look", { id: "sample", replace: true })).isError).toBe(true);
    } finally {
      await tw.close();
    }
  });

  test("chats, the front desk and ask_ticket answers can't name a folder; the user's own Claude can", async () => {
    const dir = src("chat");
    const envs: Record<string, string>[] = [{ CKANBAN_QUICK_CHAT: "looks/c1" }, { CKANBAN_QUICK_CHAT: "looks/c1", CKANBAN_FRONTDESK: "looks/c1/s" }, { CKANBAN_OUTPUT_DIR: join(d.home, "out") }];
    for (const env of envs) {
      const m = await startMcp(d, { env });
      try {
        const r = await m.call("install_look", { id: "from-chat", from: dir });
        expect({ env, err: r.isError }).toEqual({ env, err: true });
        expect(r.text).toContain("your own Claude session");
      } finally {
        await m.close();
      }
    }
    expect(existsSync(join(d.home, "looks", "from-chat"))).toBe(false);
    const mine = await startMcp(d);
    try {
      expect((await mine.call("install_look", { id: "from-chat", from: dir })).isError ?? false).toBe(false);
    } finally {
      await mine.close();
    }
  });

  test("ckanban look install inside a board run follows the run's rules", async () => {
    const make = await lookTicket("make", "cli-mine", "Cli mine");
    const own = join(d.home, "profiles", "looks", "tickets", make, "outputs", "look");
    const env = { CKANBAN_TICKET: `looks/${make}` };
    const elsewhere = await cliIn(env, ["look", "install", src("cli-elsewhere"), "--id", "cli-mine"]);
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.stderr).toContain("only from your own outputs folder");
    const other = await cliIn(env, ["look", "install", own, "--id", "sample", "--replace"]);
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("only its own look, `cli-mine`");
    expect((await cliIn(env, ["look", "install", own, "--id", "cli-mine"])).code).toBe(0);
    // The ticket that made the look may replace it while unchanged since, not after someone changed it.
    expect((await cliIn(env, ["look", "install", own, "--id", "cli-mine", "--replace"])).code).toBe(0);
    writeFileSync(join(d.home, "looks", "cli-mine", "index.html"), "<p>changed by the user</p>");
    const changed = await cliIn(env, ["look", "install", own, "--id", "cli-mine", "--replace"]);
    expect(changed.code).toBe(1);
    expect(changed.stderr).toContain("only the look it installed itself");
    expect(readFileSync(join(d.home, "looks", "cli-mine", "index.html"), "utf8")).toBe("<p>changed by the user</p>");
    const plain = await lookTicket("plain", "cli-plain", "Cli plain");
    const pr = await cliIn({ CKANBAN_TICKET: `looks/${plain}` }, ["look", "install", join(d.home, "profiles", "looks", "tickets", plain, "outputs", "look"), "--id", "cli-plain"]);
    expect(pr.stderr).toContain("only a look ticket's run");
    const chat = await cliIn({ CKANBAN_QUICK_CHAT: "looks/c1" }, ["look", "install", src("cli-chat"), "--id", "cli-chat"]);
    expect(chat.code).toBe(1);
    expect(chat.stderr).toContain("your own Claude session");
    expect(existsSync(join(d.home, "looks", "cli-plain"))).toBe(false);
    expect(existsSync(join(d.home, "looks", "cli-chat"))).toBe(false);
  });
});
