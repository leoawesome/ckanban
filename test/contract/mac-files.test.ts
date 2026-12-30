// Outside-in contract: any file on the Mac for the board's owner, from a chat (contracts/api.md "Files on the Mac").
// Who may look, save and open windows: the owner on the Mac and on their phone, never a run, another program, another
// site's page or somebody a ticket was shared with. Every file here is in the test's own temp folder.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./daemon";
import { phone, writeRemoteJson } from "./phone";
import { type Colleague, type ShareBoard, T, comesIn, share, shareBoard, ticket } from "./share";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

const API = "/api/mac-files";
let b: ShareBoard;
let id: string;
let maya: Colleague;
/** A folder outside the project and the board's data. */
let out: string;
const at = (name: string) => join(out, name);
const put = (name: string, text: string | Uint8Array, mode = 0o644) => { writeFileSync(at(name), text); chmodSync(at(name), mode); return at(name); };
const mac = <X = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => asUser<X>(b.d.url, method, API + path, body, { noOrigin: method === "GET", headers });
const q = (path: string, more = "") => `/file?path=${encodeURIComponent(path)}${more}`;
const opened = () => (existsSync(at("opened.log")) ? readFileSync(at("opened.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
/** What a save needs: the text and version as they are now. */
const edit = async (path: string) => (await mac("GET", q(path, "&edit=1"))).data as { text: string; version: string };

beforeAll(async () => {
  out = realpathSync(mkdtempSync(join(tmpdir(), "ck-contract-mac-")));
  writeFileSync(at("fake-open"), `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(at("opened.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  chmodSync(at("fake-open"), 0o755);
  b = await shareBoard("Files anywhere", { env: { CKANBAN_OPEN_BIN: at("fake-open") } });
  id = await ticket(b, "Cake labels");
  writeRemoteJson(b.d.home, true);
  mkdirSync(join(b.d.project, "docs"), { recursive: true });
  writeFileSync(join(b.d.project, "docs", "plan.md"), "# Plan\n");
  maya = await comesIn(b, id, await share(b, id), "Maya");
}, 120_000);
afterAll(async () => {
  await b?.stop();
  rmSync(out, { recursive: true, force: true });
}, 30_000);

describe("the owner", () => {
  test("finds and reads a file outside the project, on the Mac and on the phone", async () => {
    const notes = put("notes.md", "# Notes\n");
    const paths = [notes, out, "docs/plan.md", "docs", at("gone.md"), `${out}/../x`];
    const want = {
      [notes]: { root: "mac", rel: "notes.md", path: notes, kind: "file", runs: false },
      [out]: { root: "mac", rel: out.split("/").at(-1), path: out, kind: "folder", runs: false },
      "docs/plan.md": { root: "project", rel: "docs/plan.md", path: realpathSync(join(b.d.project, "docs/plan.md")), kind: "file", runs: false },
      docs: { root: "project", rel: "docs", path: realpathSync(join(b.d.project, "docs")), kind: "folder", runs: false },
    };
    expect((await mac("POST", "/find", { paths, board: b.slug, ticket: id })).data.found).toEqual(want);
    expect((await mac("POST", "/find", { paths, board: b.slug })).data.found).toEqual(want);
    expect((await phone(b.d, "POST", `${API}/find`, { paths, board: b.slug })).data.found).toEqual(want);
    // At most 200 are looked up.
    expect((await mac("POST", "/find", { paths: [...Array.from({ length: 200 }, (_, i) => `/nope/${i}`), notes] })).data.found).toEqual({});
    const seen = { path: "notes.md", content: "# Notes\n", root: "mac", dir: out, editable: true, locked: false, runs: false, tooLarge: false, binary: false };
    expect((await mac("GET", q(notes))).data).toMatchObject(seen);
    expect((await phone(b.d, "GET", API + q(notes))).data).toMatchObject(seen);
    expect(await mac("GET", q(notes, "&raw=1&download=1"))).toMatchObject({ status: 200, text: "# Notes\n", headers: { "content-security-policy": "sandbox", "content-disposition": expect.stringContaining("attachment") } });
  }, MANY_USER_REQUESTS_MS);

  test("a missing file, a folder, a very large file and one that isn't text say what they are", async () => {
    expect(await mac("GET", q(at("gone.md")))).toMatchObject({ status: 404, data: { error: "this file isn't there any more" } });
    expect((await mac("GET", q(out))).data).toEqual({ error: "this is a folder, not a file" });
    const big = put("big.log", "x".repeat(1024 * 1024 + 1));
    expect((await mac("GET", q(big))).data).toMatchObject({ tooLarge: true, content: null, editable: false });
    expect((await mac("GET", q(big, "&edit=1"))).status).toBe(413);
    const bin = put("data.bin", new Uint8Array([1, 0, 2]));
    expect((await mac("GET", q(bin))).data).toMatchObject({ binary: true, content: null, editable: false });
  }, MANY_USER_REQUESTS_MS);

  test("saves a small change, on the Mac and on the phone", async () => {
    const f = put("menu.md", "one\r\ntwo\r\n", 0o640);
    const first = await edit(f);
    expect(first.text).toBe("one\r\ntwo\r\n");
    const r = await mac("PUT", "/file", { path: f, text: "one\nTWO\n", version: first.version });
    expect(r).toMatchObject({ status: 200, data: { version: (await edit(f)).version } });
    expect(readFileSync(f, "utf8")).toBe("one\r\nTWO\r\n");
    expect(statSync(f).mode & 0o777).toBe(0o640);
    const p = await phone(b.d, "PUT", `${API}/file`, { path: f, text: "from the phone\n", version: r.data.version });
    expect(p.status).toBe(200);
    expect(readFileSync(f, "utf8")).toBe("from the phone\r\n");
  }, MANY_USER_REQUESTS_MS);

  test("a file changed meanwhile is not overwritten, until the newer version is named", async () => {
    const f = put("shared.md", "old\n");
    const { version } = await edit(f);
    writeFileSync(f, "a teammate's\n");
    const r = await mac("PUT", "/file", { path: f, text: "mine\n", version });
    expect(r).toMatchObject({ status: 409, data: { changed: true, version: (await edit(f)).version } });
    expect(readFileSync(f, "utf8")).toBe("a teammate's\n");
    expect((await mac("PUT", "/file", { path: f, text: "mine\n", version: r.data.version })).status).toBe(200);
    expect(readFileSync(f, "utf8")).toBe("mine\n");
    // Two at once from the same version: one wins, the other is told.
    const now = await edit(f);
    const both = await Promise.all(["a\n", "b\n"].map((text) => mac("PUT", "/file", { path: f, text, version: now.version })));
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
  }, MANY_USER_REQUESTS_MS);

  test("a locked file stays as it is; a link stays a link and its real file changes; nothing is left beside them", async () => {
    const locked = put("locked.md", "keep\n", 0o444);
    expect((await mac("GET", q(locked))).data).toMatchObject({ locked: true, editable: false });
    expect(await mac("PUT", "/file", { path: locked, text: "x\n", version: (await edit(locked)).version })).toMatchObject({ status: 403 });
    expect(readFileSync(locked, "utf8")).toBe("keep\n");
    const real = put("real.md", "a\n");
    symlinkSync(real, at("link.md"));
    expect((await mac("PUT", "/file", { path: at("link.md"), text: "b\n", version: (await edit(at("link.md"))).version })).status).toBe(200);
    expect(lstatSync(at("link.md")).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("b\n");
    expect(readdirSync(out).filter((n) => n.includes("ckanban-"))).toEqual([]);
  }, MANY_USER_REQUESTS_MS);

  test("opens a document and shows a file in Finder on the Mac; the phone and a forwarded request can't", async () => {
    const doc = put("prices.pdf", "%PDF");
    expect((await mac("POST", "/open", { path: doc, action: "open" })).data).toEqual({ ok: true });
    await until(async () => opened().length === 1);
    expect((await mac("POST", "/open", { path: doc, action: "reveal" })).data).toEqual({ ok: true });
    expect(opened()).toEqual([[doc], ["-R", doc]]);
    for (const action of ["open", "reveal"]) {
      expect((await phone(b.d, "POST", `${API}/open`, { path: doc, action })).status).toBe(403);
      expect((await mac("POST", "/open", { path: doc, action }, { "x-forwarded-for": "100.64.0.2" })).status).toBe(403);
    }
    // The older ways to do the same.
    expect((await phone(b.d, "POST", `/api/profiles/${b.slug}/open-file`, { path: "docs/plan.md" })).status).toBe(403);
    expect((await phone(b.d, "POST", `${T(b, id)}/outputs/a.md?action=reveal`, {})).status).toBe(403);
    expect(opened()).toHaveLength(2);
  }, MANY_USER_REQUESTS_MS);

  test("never opens what would run: an app, a script, a link to one, one without a file ending", async () => {
    const before = opened().length;
    mkdirSync(at("Cake.app/Contents"), { recursive: true });
    const script = put("go.command", "ls\n");
    symlinkSync(script, at("readme.md"));
    const bare = put("tidy", "#!/bin/sh\nls\n");
    writeFileSync(join(b.d.project, "run.sh"), "ls\n");
    for (const path of [at("Cake.app"), script, at("readme.md"), bare]) {
      const r = await mac("POST", "/open", { path, action: "open" });
      expect({ path, refused: r.status >= 400 }).toEqual({ path, refused: true });
    }
    expect((await asUser(b.d.url, "POST", `/api/profiles/${b.slug}/open-file`, { path: "run.sh" })).status).toBe(403);
    expect(opened()).toHaveLength(before);
    expect((await mac("POST", "/open", { path: script, action: "reveal" })).status).toBe(200);
    expect(opened().at(-1)).toEqual(["-R", script]);
  }, MANY_USER_REQUESTS_MS);
});

/** Every address, with a file that is there. */
const all = (path: string): [string, string, unknown?][] => [
  ["POST", `${API}/find`, { paths: [path], board: b.slug, ticket: id }],
  ["GET", API + q(path)], ["GET", API + q(path, "&raw=1")], ["GET", API + q(path, "&edit=1")],
  ["PUT", `${API}/file`, { path, text: "taken over", version: "x" }],
  ["POST", `${API}/open`, { path, action: "open" }], ["POST", `${API}/open`, { path, action: "reveal" }],
];

describe("nobody else", () => {
  test("a run, a program and another site's page get nothing", async () => {
    const f = put("private.md", "secret words\n");
    const before = opened().length;
    for (const [method, path, body] of all(f)) {
      const answers = [
        await b.d.api(method, path, body),
        await asUser(b.d.url, method, path, body, { headers: { "x-ckanban-run": `${b.slug}/${id}` } }),
        ...(method === "GET" ? [await asUser(b.d.url, method, path, undefined, { headers: { "sec-fetch-site": "same-site" } })] : []),
      ];
      expect({ method, path, got: answers.map((r) => r.status) }).toEqual({ method, path, got: answers.map(() => 403) });
      expect(JSON.stringify(answers)).not.toContain("secret words");
    }
    expect(readFileSync(f, "utf8")).toBe("secret words\n");
    expect(opened()).toHaveLength(before);
  }, MANY_USER_REQUESTS_MS);

  test("somebody the ticket was shared with opens, saves and launches nothing more than before", async () => {
    const f = put("home.md", "secret words\n");
    const other = await ticket(b, "Another ticket");
    symlinkSync(f, join(b.d.project, "docs", "way-out.md"));
    const before = opened().length;
    for (const [method, path, body] of all(f)) expect({ path, status: (await maya.call(method, path, body)).status }).toEqual({ path, status: 404 });
    const tries = [f, `docs/../../${f}`, "docs/way-out.md", join(b.d.project, "docs/way-out.md"), "docs/plan.md"];
    for (const t of [id, other]) {
      const found = await maya.call("POST", `${T(b, t)}/find-files`, { paths: tries });
      expect(found.data?.found ?? {}).toEqual({});
      for (const p of tries) expect((await maya.get(`${T(b, t)}/file?path=${encodeURIComponent(p)}`)).status).toBe(404);
      for (const method of ["PUT", "POST"]) expect((await maya.call(method, `${T(b, t)}/file?path=${encodeURIComponent(f)}`, { path: f, text: "x" })).status).toBe(404);
      expect((await maya.call("POST", `${T(b, t)}/outputs/a.md?action=reveal`, {})).status).toBe(404);
    }
    expect((await maya.call("POST", `/api/profiles/${b.slug}/open-file`, { path: "docs/plan.md" })).status).toBe(404);
    expect(readFileSync(f, "utf8")).toBe("secret words\n");
    expect(opened()).toHaveLength(before);
  }, MANY_USER_REQUESTS_MS);

  test("the ticket's own routes still open only its folders", async () => {
    const f = put("elsewhere.md", "x\n");
    expect((await b.d.api("POST", `${T(b, id)}/find-files`, { paths: [f, "docs/plan.md", "docs"] })).data.found).toEqual({ "docs/plan.md": { root: "project", rel: "docs/plan.md" } });
    expect((await b.d.api("GET", `${T(b, id)}/file?path=${encodeURIComponent(f)}`)).status).toBe(404);
  });
});
