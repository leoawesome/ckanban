// Outside-in contract: the user's looks (contracts/api.md "Looks", contracts/looks.md). Read only; ids are plain folder
// names; links out of the folder, hard links, odd files and big pages are refused; the phone gets the same answers;
// the guide is in the looks folder after start-up.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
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

  test("looks are read only: every other method is 404", async () => {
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
