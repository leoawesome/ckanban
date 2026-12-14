// Outside-in contract: the user's looks (contracts/api.md "Looks", contracts/looks.md). Read only; ids are plain folder
// names; links out of the folder, hard links, odd files and big pages are refused; the phone gets the same answers;
// the guide is in the looks folder after start-up.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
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

  test("looks are read only: every other method is 404, and adding one is for the user only", async () => {
    const add = await d.api("POST", "/api/looks", { id: "sneaky", name: "x", kit: 1, html: "x" });
    expect(add.status).toBe(403);
    expect(existsSync(join(d.home, "looks", "sneaky"))).toBe(false);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await d.api(m, "/api/looks/sample", m === "DELETE" ? undefined : { html: "x" });
      expect({ m, status: r.status }).toEqual({ m, status: 404 });
    }
    expect((await d.api("GET", "/api/looks/sample")).status).toBe(200);
  });

  test("phone access gets the same answers through its gate, and nothing without it", async () => {
    const r = await phone(d, "GET", "/api/looks/sample");
    expect(r.status).toBe(200);
    expect(r.data.id).toBe("sample");
    expect((await phone(d, "GET", "/api/looks/..%2Foutside")).status).toBe(404);
    expect((await phone(d, "GET", "/api/looks/linked")).text).not.toContain(SECRET);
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
    expect((await d.api("POST", "/api/profiles", { name: "Looks", path: d.project })).status).toBe(201);
    const t = await d.api("POST", "/api/profiles/looks/tickets", { title: "Make a look: test" });
    expect(t.status).toBe(201);
    const out = join(d.home, "profiles", "looks", "tickets", t.data.id, "outputs", "look");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "look.json"), JSON.stringify({ name: "From a run", kit: 1 }));
    writeFileSync(join(out, "index.html"), "<p>run</p>");
    const run = await startMcp(d, { env: { CKANBAN_TICKET: `looks/${t.data.id}` } });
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
});
