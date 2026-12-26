// Outside-in contract: what answers on the share port (contracts/api.md "Sharing a ticket"). Somebody who is in tries
// every address of the document, read from the document itself; only the listed ones answer. Also requests no browser
// sends: dot segments, encoded slashes, repeated headers, another Host or Origin.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { until } from "./daemon";
import { settled } from "./runs";
import { type Colleague, HOST, type Link, SHARE_HOST, type ShareBoard, T, call, comesIn, share, shareBoard, taskOf, ticket, user, wire } from "./share";

let b: ShareBoard;
let id: string;
let task: string;
let sub: string;
let underSub: string;
let other: string;
let otherTask: string;
let link: Link;
let maya: Colleague;
const NOPE = '{"error":"not found"}';
const TITLE = "Zebra checkout plan";

beforeAll(async () => {
  b = await shareBoard("Quokka board");
  const mark = b.s.set("main", [{ text: "Planned it.", tools: [{ name: "Bash", input: { command: "ls" } }], outputs: { "notes.md": "# Notes" } }]);
  id = await ticket(b, TITLE, { body: `Private words ${mark}`, status: "ready", mode: "auto" });
  await settled(b.d, b.slug, id, (t) => t.runCount === 1);
  task = await taskOf(b, id, "A task of it");
  sub = await taskOf(b, id, "A sub-feature", "", { main: true, partOf: id });
  underSub = await taskOf(b, sub, "Under the sub-feature");
  other = await ticket(b, "Walrus ticket", { body: b.s.set("other", [{}]), status: "ready", mode: "auto" });
  await settled(b.d, b.slug, other, (t) => t.runCount === 1);
  otherTask = await taskOf(b, other, "Walrus task");
  link = await share(b, id);
  maya = await comesIn(b, id, link, "Maya");
}, 120_000);
afterAll(() => b?.stop(), 30_000);

/** Every `METHOD /path` of the document's tables and lists, its `:names` filled in. */
function documented(fill: (name: string, path: string) => string): { method: string; path: string }[] {
  const md = readFileSync(resolve(import.meta.dir, "..", "..", "contracts", "api.md"), "utf8");
  const out = new Map<string, { method: string; path: string }>();
  const add = (methods: string, raw: string) => {
    for (const method of methods.split(/[/,| ]+/).filter((m) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(m))) {
      const path = raw.split("?")[0].replace(/\/:?[\w.-]*\*$/, "/x").replace(/<[^>]+>|:([a-zA-Z]+)\*?/g, (_, n) => fill(n ?? "", raw));
      out.set(`${method} ${path}`, { method, path });
    }
  };
  let base = "";
  for (const line of md.split("\n")) {
    const head = /Base path:? `(\/api\/[^`]+)`|under `(\/api\/profiles[^`]+)`/.exec(line);
    if (head) base = (head[1] ?? head[2]).replace(/\/\.\.\.$/, "");
    if (line.startsWith("#")) base = /`(\/api\/[^`]+)`/.exec(line)?.[1]?.replace(/\/\.\.\.$/, "") ?? "/api/profiles/:slug/tickets/:id";
    const row = /^\|\s*`?([A-Z/, ]+)`?\s*\|\s*`([^`]+)`/.exec(line);
    if (row && row[2].startsWith("/")) {
      add(row[1], row[2]);
      if (!row[2].startsWith("/api/")) add(row[1], base + row[2]);
    }
    for (const m of line.matchAll(/`((?:GET|POST|PUT|PATCH|DELETE)(?:\/(?:GET|POST|PUT|PATCH|DELETE))*) (\/[^`\s]*)/g)) add(m[1], m[2]);
  }
  return [...out.values()];
}

/** What a person who is in may ask for: the document's two lists, for the shared ticket and its tasks. */
const LISTED = [
  /^GET \/api\/profiles\/[^/]+\/tickets\/[^/]+(\/(conversation|simplified|family-view|status|guests|usage|diff|outputs(\/.+)?|file|live-tab|tool\/[^/]+|agent\/[^/]+|workflow\/[^/]+\/(script|agent\/[^/]+)))?$/,
  /^POST \/api\/profiles\/[^/]+\/tickets\/[^/]+\/find-files$/,
  /^GET \/api\/profiles\/[^/]+\/huddles(\/[^/]+(\/participants\/[^/]+\/session(\/tool\/[^/]+)?)?)?$/,
  /^GET \/api\/attachments\/[^/]+(\/info)?$/, /^GET \/api\/avatars$/,
  /^GET \/api\/share\/[^/]+\/(me|events|tickets|messages)$/, /^PATCH \/api\/share\/[^/]+\/me$/,
  /^POST \/api\/share\/[^/]+\/(open|join|leave|here|messages|messages\/[^/]+\/remind|attachments|keys\/[^/]+)$/,
  /^GET \/(t\/[^/]+|assets\/.*|[^/]+\.(png|ico|svg))$/,
];
const listed = (r: { method: string; path: string }) => LISTED.some((x) => x.test(`${r.method} ${r.path}`));

test("somebody who is in tries every address of the document: only the listed ones answer", async () => {
  const all = documented((n) => ({ slug: b.slug, id, sid: link.sid })[n] ?? "x");
  expect(all.length).toBeGreaterThan(350);
  const own = all.filter((r) => r.path.includes(`/tickets/${id}/`));
  expect(own.length).toBeGreaterThan(60);
  const wrong: string[] = [];
  let tried = 0;
  const one = async (r: { method: string; path: string }) => {
    tried++;
    const a = await maya.call(r.method, r.path, {});
    if (a.status !== 404 || a.text !== NOPE) wrong.push(`${r.method} ${r.path}: ${a.status} ${a.text.slice(0, 100)}`);
  };
  const shut = all.filter((r) => !listed(r));
  expect(shut.length).toBeGreaterThan(300);
  for (let i = 0; i < shut.length; i += 20) await Promise.all(shut.slice(i, i + 20).map(one));
  // Every read also as a change, and every change as a read.
  const turned = all.flatMap((r) => (r.method === "GET" ? ["POST", "PUT", "PATCH", "DELETE"] : ["GET"]).map((method) => ({ ...r, method }))).filter((r) => !listed(r) && !r.path.startsWith("/api/share/"));
  for (let i = 0; i < turned.length; i += 20) await Promise.all(turned.slice(i, i + 20).map(one));
  expect(tried).toBeGreaterThan(900);
  expect(wrong).toEqual([]);
  // Nothing of it changed the ticket.
  const t = (await b.d.api("GET", T(b, id))).data;
  expect([t.title, t.runCount, t.running]).toEqual([TITLE, 1, false]);
}, 120_000);

test("the listed reads answer in the board's shapes, for the shared ticket and its task", async () => {
  for (const x of [id, task]) {
    for (const p of ["", "/conversation", "/family-view", "/status", "/guests", "/usage", "/outputs"]) {
      const r = await maya.get(T(b, x) + p);
      expect([p, r.status]).toEqual([p, 200]);
      expect(r.headers["x-ckanban-listener"]).toBe("share");
    }
  }
  const t = (await maya.get(T(b, id))).data;
  expect([t.id, t.title]).toEqual([id, TITLE]);
  for (const k of ["worktree", "sessionId", "resumeCommand", "browsers", "shared", "workdir", "sendCards"]) expect(k in t).toBe(false);
  expect(JSON.stringify(t)).not.toContain(b.d.project);
  const chat = await until(async () => {
    const text = (await maya.get(`${T(b, id)}/conversation`)).text;
    return text.includes("Planned it.") && /"(tu_[^"]+)"/.test(text) ? text : null;
  }, 10_000, "the chat with its step");
  const step = /"(tu_[^"]+)"/.exec(chat)![1];
  expect((await maya.get(`${T(b, id)}/tool/${step}`)).status).toBe(200);
  expect((await maya.get(`${T(b, id)}/outputs/notes.md`)).text).toBe("# Notes");
  expect((await maya.get("/api/avatars")).status).toBe(200);
  expect((await maya.get(`/api/profiles/${b.slug}/huddles?ticket=${id}`)).status).toBe(200);
  const list = (await maya.get(`${maya.base}/tickets`)).data;
  expect(list.after).toBeNull();
  expect(list.tickets.map((x: any) => x.id).slice(0, 2)).toEqual([id, task]);
}, 60_000);

test("another ticket, a task of another feature, a sub-feature and another board are not found, in the same words", async () => {
  const folder = join(b.root, "second");
  mkdirSync(folder);
  const made = await b.d.api("POST", "/api/profiles", { name: "Second", path: folder });
  expect(made.status).toBe(201);
  for (const x of [other, otherTask, sub, underSub, "t_20200101_aaaa", "../" + other, "%2e%2e"]) {
    for (const p of ["", "/conversation", "/diff", "/outputs", "/usage", "/file?path=README.md"]) expect([x, p, (await maya.get(T(b, x) + p)).text]).toEqual([x, p, NOPE]);
  }
  for (const slug of [made.data.slug, "nope", ".."]) expect((await maya.get(`/api/profiles/${slug}/tickets/${id}`)).text).toBe(NOPE);
  for (const p of [`/api/profiles/${b.slug}/huddles`, `/api/profiles/${b.slug}/huddles?ticket=${other}`, `/api/profiles/${b.slug}/huddles?ticket=${id}&ticket=${other}`.replace(id, other), `/api/profiles/${b.slug}/huddles/h_x`]) expect((await maya.get(p)).text).toBe(NOPE);
}, 60_000);

test("a sub-feature shows as one line: its name, and nothing else of it opens", async () => {
  const seen = (await maya.get(`${maya.base}/tickets`)).data.tickets.map((t: any) => t.id);
  expect(seen).toContain(task);
  for (const x of [sub, underSub]) expect(seen).not.toContain(x);
  expect((await maya.get(T(b, sub))).text).toBe(NOPE);
});

test("odd paths are never put right: they are not found", async () => {
  const at = T(b, id);
  const odd = [
    `/api/profiles/${b.slug}/tickets/${other}/../${id}/conversation`, `${at}/../${other}`, `${at}/./conversation`, `${at}//conversation`, `/${at}`, `//api/shares`, `${at}/conversation/`,
    `${at}/%2e%2e/${other}`, `${at}%2fconversation`, `${at}/outputs/..%2f..%2fticket.md`, `${at}/outputs/%2e%2e/ticket.md`, `${at}/outputs/../ticket.md`, `${at}/outputs/%252e%252e/ticket.md`,
    `${at}/outputs/..%5c..%5cticket.md`, `${at}/tool/%2e%2e%2fconversation`, `${at}/conversation%00`, `${at}/conversation%`, `${at}/conversation%zz`, `${at}/%ff`, `/api/share/${link.sid}/../../shares`,
    `/api/share/${link.sid}/%2e%2e/%2e%2e/shares`, `/API/shares`, `/api;x/shares`, `/t/${link.sid}/../../index.html`, "/assets/../index.html", "/assets/%2e%2e/index.html", "/index.html", "/", "/sw.js", "/t/x", "/web/dist/share.html",
    `http://${SHARE_HOST}${at}`, `http://127.0.0.1:${b.d.port}/api/shares`,
  ];
  for (const p of odd) {
    const r = await wire(b.d.sharePort, [`GET ${p} HTTP/1.1`, `host: ${SHARE_HOST}`, `cookie: ${maya.cookie}`]);
    expect([p, /^HTTP\/1\.1 (404|400) /.test(r), r.includes(TITLE), r.includes("board's own page")]).toEqual([p, true, false, false]);
  }
  // The decoded form of an ordinary path is the same path.
  expect((await maya.get(at.replace("tickets", "%74ickets"))).status).toBe(200);
}, 60_000);

test("Host, Origin, the board's own headers, upgrades and doubled cookies", async () => {
  const at = `${T(b, id)}`;
  for (const host of [HOST, "127.0.0.1", `localhost:${b.d.sharePort}`, `${SHARE_HOST}.evil.dev`, `${SHARE_HOST}:443`]) expect((await call(b.d, "GET", at, { cookie: maya.cookie, host })).text).toBe(NOPE);
  const get = (...lines: string[]) => wire(b.d.sharePort, [`GET ${at} HTTP/1.1`, ...lines]);
  expect(await get(`host: ${SHARE_HOST}`, `cookie: ${maya.cookie}`)).toStartWith("HTTP/1.1 200");
  expect(await get(`host: ${SHARE_HOST}`, `host: ${HOST}`, `cookie: ${maya.cookie}`)).not.toStartWith("HTTP/1.1 200");
  expect(await get(`cookie: ${maya.cookie}`)).not.toStartWith("HTTP/1.1 200");
  // The pass sent twice counts as none, whichever comes first.
  const fake = `${maya.cookie.split("=")[0]}=${"A".repeat(43)}`;
  for (const c of [`${fake}; ${maya.cookie}`, `${maya.cookie}; ${fake}`]) expect(await get(`host: ${SHARE_HOST}`, `cookie: ${c}`)).toStartWith("HTTP/1.1 404");
  expect(await get(`host: ${SHARE_HOST}`, `cookie: ${maya.cookie}`, `cookie: ${fake}`)).toStartWith("HTTP/1.1 404");
  for (const h of ["x-ckanban-run", "x-ckanban-huddle-agent", "x-ckanban-quick-chat", "x-ckanban-ask", "x-ckanban-agent", "x-ckanban-agent-pass", "x-ckanban-team-pass", "tailscale-user-login", "upgrade"]) {
    expect([h, (await call(b.d, "GET", at, { cookie: maya.cookie, headers: { [h]: h === "upgrade" ? "websocket" : `${b.slug}/${id}` } })).text]).toEqual([h, NOPE]);
  }
  // A change needs exactly the page's own Origin.
  for (const origin of ["", "null", `http://${SHARE_HOST}`, `https://${HOST}`, `https://${SHARE_HOST}.evil.dev`, `https://${SHARE_HOST}:443`, `http://127.0.0.1:${b.d.port}`]) {
    expect([origin, (await maya.call("POST", `${maya.base}/messages`, { text: "x", requestId: "r1" }, { headers: { origin } })).text]).toEqual([origin, NOPE]);
  }
  const twice = await wire(b.d.sharePort, [`POST ${maya.base}/here HTTP/1.1`, `host: ${SHARE_HOST}`, `cookie: ${maya.cookie}`, `origin: https://${SHARE_HOST}`, `origin: https://evil.dev`, "content-type: application/json", "content-length: 2", "", "{}"]);
  expect(twice).toStartWith("HTTP/1.1 404");
  expect((await maya.call("POST", `${maya.base}/messages`, {}, { headers: { "content-type": "text/plain" } })).text).toBe(NOPE);
  // Nobody is the user here, and the share port's cookies mean nothing on the board's own ports.
  expect((await b.d.api("GET", "/api/shares", undefined, { cookie: maya.cookie })).status).toBe(403);
}, 60_000);

test("every answer has the closed headers; the page is the same bytes for every link", async () => {
  const seen = [await maya.get(`/t/${link.sid}`), await maya.get("/t/AAAAAAAAAA"), await maya.get("/assets/share.js"), await maya.get("/icon-192.png"), await maya.get(T(b, id)), await maya.get("/api/nope"), await maya.get(`${maya.base}/me`)];
  expect(seen.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 404, 200]);
  for (const r of seen) {
    expect(r.headers).toMatchObject({ "x-ckanban-listener": "share", "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
  }
  expect(seen[0].text).toContain("Shared ticket");
  expect(seen[1].text).toBe(seen[0].text);
  const csp = seen[0].headers["content-security-policy"] as string;
  for (const part of ["frame-ancestors 'none'", "script-src 'self'", "object-src 'none'", "base-uri 'none'"]) expect(csp).toContain(part);
});

test("before Let in no answer holds the ticket's title, id, text or the board's name", async () => {
  const asks = await ticket(b, "Heron secret title", { body: "Heron secret body" });
  const l = await share(b, asks, true);
  const { Colleague } = await import("./share");
  const ben = new Colleague(b, l);
  const answers = [await ben.get(`/t/${l.sid}`), await ben.open(), await ben.open("A".repeat(43)), await ben.get(`${ben.base}/me`), await ben.get(T(b, asks))];
  const joined = await ben.join("Ben");
  expect(joined.data.state).toBe("waiting");
  const st = await ben.follow();
  await until(() => st.all.length, 5_000, "the first event");
  await b.d.api("PATCH", T(b, asks), { body: "Heron secret body, longer" });
  answers.push(joined, await ben.get(`${ben.base}/me`));
  for (const p of ["/tickets", "/messages", "/nope"]) answers.push(await ben.get(ben.base + p));
  for (const p of ["", "/conversation", "/diff", "/usage"]) answers.push(await ben.get(T(b, asks) + p));
  answers.push(await ben.get("/api/avatars"), await ben.says("let me in"), await ben.call("POST", `${ben.base}/here`), await ben.get(T(b, id)));
  await Bun.sleep(500);
  const text = answers.map((a) => a.text + JSON.stringify(a.headers)).join("\n") + st.raw();
  for (const word of ["Heron", asks, "Quokka", b.slug, TITLE, id]) expect([word, text.includes(word)]).toEqual([word, false]);
  // Then let in: the stream says so and the ticket opens.
  const one = (await user(b, "GET", `${T(b, asks)}/share`)).data.share.joins[0];
  expect((await user(b, "POST", `${T(b, asks)}/share/joins/${one.id}`, { answer: "let-in", name: "Ben" })).status).toBe(200);
  await until(() => st.all.some((e) => e.type === "share.me" && e.state === "in"), 5_000, "let in");
  expect((await ben.get(T(b, asks))).data.title).toBe("Heron secret title");
  // Another share's pass opens nothing here.
  expect((await ben.get(T(b, id))).text).toBe(NOPE);
  expect((await maya.get(T(b, asks))).text).toBe(NOPE);
  st.close();
}, 60_000);

test("files: what version history keeps, never .env, links out or files outside", async () => {
  const at = T(b, id);
  const dir = b.d.project;
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "untouched.txt"), "nobody changed this");
  for (const path of ["untouched.txt", ".env", "../data/config.json", join(b.d.home, "shares.json"), "/etc/hosts", "README.md"]) {
    for (const raw of ["", "&raw=1", "&raw=1&download=1"]) expect([path, raw, (await maya.get(`${at}/file?path=${encodeURIComponent(path)}${raw}`)).text]).toEqual([path, raw, NOPE]);
  }
  const found = await maya.call("POST", `${at}/find-files`, { paths: ["untouched.txt", ".env", "/etc/hosts", join(b.d.home, "shares.json")] });
  expect([found.status, found.data]).toEqual([200, { found: {} }]);
  // An attachment opens only when a chat, a description or a message of the share holds it.
  const up = await fetch(`${b.d.url}/api/attachments`, { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array([137, 80, 78, 71]) });
  const url = ((await up.json()) as any).url as string;
  expect((await maya.get(url)).text).toBe(NOPE);
  await b.d.api("PATCH", T(b, id), { body: `Look: ![](${url})` });
  expect(JSON.stringify((await maya.get(at)).data)).toContain(url);
  expect((await maya.get(url)).status).toBe(200);
  // A recording comes in parts, only once it is in the share.
  const wav = `RIFF....WAVEfmt ${Array.from({ length: 4000 }, (_, n) => String(n).padStart(5, "0")).join("")}`;
  const sent = await fetch(`${b.d.url}/api/attachments`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-file-name": "a.wav" }, body: wav });
  const rec = ((await sent.json()) as any).url as string;
  const part = (range: string) => maya.call("GET", rec, undefined, { headers: { range } });
  expect((await part("bytes=0-1")).text).toBe(NOPE);
  await b.d.api("PATCH", T(b, id), { body: `Listen: [a.wav](${rec})` });
  await maya.get(at);
  const got = await part("bytes=9000-18999");
  expect([got.status, got.headers["content-range"], got.headers["content-length"], got.headers["content-type"]]).toEqual([206, `bytes 9000-18999/${wav.length}`, "10000", "audio/wav"]);
  expect(got.text).toBe(wav.slice(9000, 19000));
  expect([(await part(`bytes=${wav.length}-`)).status, (await maya.get(rec)).text]).toEqual([416, wav]);
}, 60_000);

test("sharing a sub-feature or one feature shows no name of the tickets above or beside it", async () => {
  const top = await ticket(b, "Ibis feature", { status: "backlog" });
  const beside = await taskOf(b, top, "Ibis neighbour");
  const mid = await taskOf(b, top, "Lemur part", "", { main: true, partOf: top });
  const below = await taskOf(b, mid, "Lemur task");
  const deep = await taskOf(b, mid, "Lemur deeper part", "", { main: true, partOf: mid });
  const hidden = await taskOf(b, deep, "Okapi inside");
  const zoe = await comesIn(b, mid, await share(b, mid), "Zoe");
  let text = "";
  for (const x of [mid, below]) for (const p of ["", "/family-view", "/status", "/usage", "/conversation", "/guests", "/simplified"]) text += `\n${x}${p}: ${(await zoe.get(T(b, x) + p)).text}`;
  text += (await zoe.get(`${zoe.base}/tickets`)).text;
  expect(text).toContain("Lemur task");
  for (const word of ["Ibis", top, beside, "Okapi", hidden]) expect([word, text.split("\n").filter((l) => l.includes(word)).map((l) => l.slice(0, 1500))]).toEqual([word, []]);
  // The sub-feature under it is one line, with its name.
  const rows = (await zoe.get(`${T(b, mid)}/family-view`)).data;
  expect(rows.map((r: any) => [r.id, r.depth, r.parent])).toEqual([[mid, 0, null], [below, 1, mid], [deep, 1, mid]]);
  expect(rows[2]).toEqual({ id: deep, depth: 1, parent: mid, subFeature: true, title: "Lemur deeper part", status: "backlog" });
  await user(b, "DELETE", `${T(b, mid)}/share`);
}, 60_000);

test("a meeting of the shared ticket can be read, a helper's steps too, and nobody else's", async () => {
  const P = `/api/profiles/${b.slug}`;
  const start = async (ticketId: string) => {
    const r = await user(b, "POST", `${P}/huddles`, { ticketId, roster: [{ handle: "walker", role: "Walker", prompt: "Walk." }], question: `About ${ticketId}` });
    expect([r.status, r.data.error ?? null]).toEqual([201, null]);
    return r.data;
  };
  const [ours, theirs] = [await start(id), await start(other)];
  const seat = "walker";
  const at = `${P}/huddles/${ours.id}`;
  const h = await maya.get(at);
  expect([h.status, h.text.includes(ours.id), h.text.includes(b.d.project), /"(token|sessionId|resumeCommand)"/.test(h.text)]).toEqual([200, true, false, false]);
  expect((await maya.get(`${P}/huddles?ticket=${id}`)).data.map((x: any) => x.id)).toEqual([ours.id]);
  await until(async () => (await maya.get(`${at}/participants/${seat}/session`)).status === 200, 15_000, "the helper's steps");
  for (const p of [`${P}/huddles/${theirs.id}`, `${P}/huddles/${theirs.id}/participants/${seat}/session`, `${at}/participants/${seat}`, `${at}/participants/${seat}/session/x`, `${at}/messages`, `${at}/brief`, `${at}/findings`]) expect([p, (await maya.get(p)).text]).toEqual([p, NOPE]);
  for (const p of ["/close", "/messages", `/participants/${seat}/wake`]) expect([p, (await maya.call("POST", at + p, { text: "x" })).text]).toEqual([p, NOPE]);
  expect((await b.d.api("GET", at)).data.huddle.status).toBe("live");
  for (const x of [ours, theirs]) await user(b, "POST", `${P}/huddles/${x.id}/close`, {});
}, 60_000);
