// Outside-in contract: the board's writes that need no run (Rust port R2a, docs/rust-port-board-plan.md): boards
// POST/PATCH/DELETE, tickets created, changed, moved between columns and boards, deleted; comments, snooze, seen, the
// chat's squad and teammate cards, attachments, avatars and snippets; a saved key masked in answers and in the
// comments file. One script of requests, checked against any server; under a Rust server (CKANBAN_CONTRACT_DAEMON
// set) the same script also runs on Bun alone and both must answer the same and leave the same bytes in the data
// folder (ids and times aside). Nothing here starts a run: no ticket goes to Ready or Planning.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { parseTicketFile } from "./files";
import { startLegacyDaemon } from "./legacy-team";
import { dropRunTemp, Golden } from "./golden";

const SLUG = "writes";
const SECRET = "sntrys_SECRET_value_9d1c42aa";
/** A whole picture: a cut one is answered with `incomplete` (upload-arrived.test.ts). */
const PNG = new Uint8Array(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex"));

/** A board key saved before the start: every answer and every comment written must hide it. */
function seed(home: string): void {
  const at = "2026-11-01T08:00:00.000Z";
  const pass = { id: "k1", kind: "key", name: "Sentry", claudeName: null, envName: "SENTRY_TOKEN", board: SLUG, secret: SECRET, status: "connected", error: null, createdAt: at, savedAt: at };
  const f = join(home, "automation-passes.json");
  writeFileSync(f, JSON.stringify({ version: 1, passes: [pass] }, null, 2) + "\n");
  chmodSync(f, 0o600);
  // The starter snippets came after Bun (they'd add four snippets to the comparison): this data folder already had them.
  writeFileSync(join(home, "snippet-starters.json"), JSON.stringify({ addedAt: at }, null, 2) + "\n");
}

interface Step {
  what: string;
  status: number;
  data: unknown;
}

/**
 * The script: every request in order, with the answers. `check` runs the concrete expectations (any server); the
 * answers come back for the comparison with Bun.
 */
async function script(d: Daemon, check: boolean): Promise<Step[]> {
  const steps: Step[] = [];
  const P = `/api/profiles/${SLUG}`;
  const call = async (what: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await d.api(method, path, body, headers);
    steps.push({ what, status: r.status, data: r.data });
    if (check) expect(r.text.includes(SECRET)).toBe(false);
    return r;
  };
  const expectStatus = (r: { status: number }, s: number, what: string) => {
    if (check) expect({ what, status: r.status }).toEqual({ what, status: s });
  };

  // Boards.
  expectStatus(await call("board", "POST", "/api/profiles", { name: "Writes", path: d.project, effort: "high" }), 201, "board");
  expectStatus(await call("board no name", "POST", "/api/profiles", { path: d.project }), 400, "board no name");
  expectStatus(await call("board same folder", "POST", "/api/profiles", { name: "Again", path: d.project }), 400, "board same folder");
  expectStatus(await call("board bad effort", "POST", "/api/profiles", { name: "X", path: d.project, effort: "huge" }), 400, "bad effort");
  const other = join(d.project, "other");
  await Bun.write(join(other, "README.md"), "other\n");
  expectStatus(await call("other board", "POST", "/api/profiles", { name: "Other board", path: other }), 201, "other board");
  const patched = await call("board patch", "PATCH", P, { name: "Writes 2", copyFiles: [" .env ", ".env", ""], stallMinutes: 30, runCapUsd: 0, freshChatTokens: 1234.6, taskModels: { build: { model: "sonnet", effort: "low" }, review: { model: "fable", effort: "high" } }, claudeAiConnectors: "none", ultracode: true });
  expectStatus(patched, 200, "board patch");
  if (check) expect(patched.data).toMatchObject({ name: "Writes 2", copyFiles: [".env"], stallMinutes: 30, freshChatTokens: 1235, taskModels: null, claudeAiConnectors: "none", ultracode: true });
  if (check) expect("runCapUsd" in patched.data).toBe(false);
  expectStatus(await call("board bad stall", "PATCH", P, { stallMinutes: 1.5 }), 400, "bad stall");

  // Tickets.
  const a = await call("create A", "POST", `${P}/tickets`, { title: "⭐ First ticket", body: `Uses ${SECRET} somewhere`, tags: ["UI", "#ui", "Big Thing"], needs: [" Phone ", "phone"] });
  expectStatus(a, 201, "create A");
  if (check) expect(a.data).toMatchObject({ title: "⭐ First ticket", tags: ["ui", "big-thing"], needs: ["phone"], status: "backlog", mode: "interview", main: true, body: "Uses ${SENTRY_TOKEN} somewhere" });
  const A = `${P}/tickets/${a.data.id}`;
  const b = await call("create B", "POST", `${P}/tickets`, { title: "Second", status: "review", mode: "auto", important: true });
  const B = `${P}/tickets/${b.data.id}`;
  const c = await call("create C", "POST", `${P}/tickets`, { title: "Travels", body: "goes elsewhere", tags: ["trip"] });
  const C = `${P}/tickets/${c.data.id}`;
  expectStatus(await call("create no title", "POST", `${P}/tickets`, { body: "x" }), 400, "no title");
  expectStatus(await call("create bad kind", "POST", `${P}/tickets`, { title: "k", kind: "nope" }), 400, "bad kind");
  expectStatus(await call("create bad model", "POST", `${P}/tickets`, { title: "m", model: "gpt" }), 400, "bad model");
  expectStatus(await call("create under another", "POST", `${P}/tickets`, { title: "u", parentId: a.data.id }), 400, "under another");

  expectStatus(await call("rename A", "PATCH", A, { title: "Renamed", body: "New body.", expectedBody: `Uses ${SECRET} somewhere` }), 200, "rename A");
  expectStatus(await call("stale body", "PATCH", A, { body: "x", expectedBody: "not it" }), 409, "stale body");
  expectStatus(await call("tags A", "PATCH", A, { tags: ["Alpha", "beta"], suggestedTags: ["beta", "gamma"] }), 200, "tags A");
  expectStatus(await call("pin A", "PATCH", A, { pinned: true }), 200, "pin A");
  expectStatus(await call("order A", "PATCH", A, { order: 7 }), 200, "order A");
  const done = await call("A to done", "PATCH", A, { status: "done" });
  if (check) expect(done.data).toMatchObject({ status: "done", pinnedAt: null });
  const back = await call("A to backlog", "PATCH", A, { status: "backlog" });
  if (check) expect(back.data.reopenedFrom).toEqual({ status: "done", outcome: null });
  expectStatus(await call("A settings", "PATCH", A, { important: false, mode: "auto", notice: null, runCapUsd: 2, model: "opus", effort: "high", ultracode: true }), 200, "A settings");
  expectStatus(await call("bad status", "PATCH", A, { status: "sideways" }), 400, "bad status");
  expectStatus(await call("bad pinned", "PATCH", A, { pinned: "yes" }), 400, "bad pinned");
  expectStatus(await call("bad parentId", "PATCH", A, { parentId: "x" }), 400, "bad parentId");
  expectStatus(await call("model from a run", "PATCH", A, { model: "opus" }, { "x-ckanban-run": `${SLUG}/${b.data.id}` }), 403, "model from run");
  expectStatus(await call("change from an idle run", "PATCH", A, { title: "x" }, { "x-ckanban-run": `${SLUG}/${b.data.id}` }), 403, "idle run");
  expectStatus(await call("own ticket from its run", "PATCH", B, { title: "x" }, { "x-ckanban-run": `${SLUG}/${b.data.id}` }), 403, "own run");
  expectStatus(await call("star from its own run", "PATCH", B, { important: false }, { "x-ckanban-run": `${SLUG}/${b.data.id}` }), 403, "own star");
  expectStatus(await call("unknown ticket", "PATCH", `${P}/tickets/t_20000101_none`, { title: "x" }), 404, "unknown ticket");

  // Comments: masked as they are saved.
  const note = await call("comment", "POST", `${A}/comments`, { text: `  see ${SECRET}  ` });
  expectStatus(note, 201, "comment");
  if (check) expect(note.data).toMatchObject({ author: "user", text: "see ***" });
  expectStatus(await call("empty comment", "POST", `${A}/comments`, { text: " " }), 400, "empty comment");
  await call("comment 2", "POST", `${A}/comments`, { text: "second" });
  const page = await call("comments page", "GET", `${A}/comments?last=1`);
  if (check) expect(page.data).toMatchObject({ earlier: 2, total: 3, comments: [{ text: "second" }] }); // the first: its move to Done
  await call("all comments", "GET", `${A}/comments`);

  // Inbox snooze (B waits in Review), seen, cards.
  expectStatus(await call("snooze idle", "POST", `${A}/snooze`, {}), 409, "snooze idle");
  expectStatus(await call("snooze bad hours", "POST", `${B}/snooze`, { hours: 9999 }), 400, "snooze hours");
  const snoozed = await call("snooze B", "POST", `${B}/snooze`, { forever: true });
  expectStatus(snoozed, 200, "snooze B");
  if (check) expect(snoozed.data.snooze.until).toBe("9999-12-31T23:59:59.000Z");
  expectStatus(await call("unsnooze B", "DELETE", `${B}/snooze`), 200, "unsnooze B");
  expectStatus(await call("snooze from a run", "POST", `${B}/snooze`, {}, { "x-ckanban-run": `${SLUG}/${a.data.id}` }), 403, "snooze run");
  const seen = await call("seen B", "POST", `${B}/seen`, {});
  if (check) expect(typeof seen.data.seenAt).toBe("string");
  expectStatus(await call("squad card", "PUT", `${A}/squad-cards/s1`, { state: "saved", name: " Crew ", scope: "board" }), 200, "squad card");
  expectStatus(await call("teammate card", "PUT", `${A}/teammate-cards/m1`, { state: "dismissed" }), 200, "teammate card");
  expectStatus(await call("bad card", "PUT", `${A}/squad-cards/s2`, { state: "maybe" }), 400, "bad card");
  expectStatus(await call("card from a run", "PUT", `${A}/teammate-cards/m2`, { state: "saved" }, { "x-ckanban-run": `${SLUG}/${b.data.id}` }), 403, "card run");

  // Move C to the other board; then B (Review) can't move.
  const moved = await call("move C", "POST", `${C}/move`, { board: "other-board" });
  expectStatus(moved, 201, "move C");
  expectStatus(await call("move B", "POST", `${B}/move`, { board: "other-board" }), 400, "move B");
  expectStatus(await call("move nowhere", "POST", `${B}/move`, { board: "nope" }), 404, "move nowhere");

  // Attachments: a pasted image, referenced by a ticket that is then deleted (the file goes with it).
  const res = await fetch(`${d.url}/api/attachments`, { method: "POST", body: PNG, headers: { "content-type": "image/png" } });
  const up = { status: res.status, data: await res.json() as any };
  steps.push({ what: "upload", status: up.status, data: up.data });
  expectStatus(up, 201, "upload");
  const name = String(up.data.url).split("/").pop()!;
  const got = await fetch(`${d.url}${up.data.url}?name=${encodeURIComponent("my [pic].png")}`);
  if (check) {
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(got.headers.get("content-disposition")).toBe(`inline; filename="my (pic).png"; filename*=UTF-8''my%20(pic).png`);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG);
  }
  await call("attachment info", "GET", `${up.data.url}/info`);
  const pic = await call("create D", "POST", `${P}/tickets`, { title: "Has a picture", body: `![shot](/api/attachments/${name})` });
  expectStatus(await call("delete D", "DELETE", `${P}/tickets/${pic.data.id}`), 204, "delete D");
  if (check) expect(existsSync(join(d.home, "attachments", name))).toBe(false);
  expectStatus(await call("delete B from a run", "DELETE", B, undefined, { "x-ckanban-run": `${SLUG}/${a.data.id}` }), 403, "delete from run");
  expectStatus(await call("delete B", "DELETE", B), 204, "delete B");
  expectStatus(await call("B is gone", "GET", B), 404, "B gone");

  // Avatars and snippets.
  expectStatus(await call("avatar", "PUT", "/api/avatars/qa", { animal: "fox", tile: "teal", face: "cat", color: "#AABBCC" }), 200, "avatar");
  expectStatus(await call("claude name", "PUT", "/api/avatars/claude/name", { name: "  Clawd " }), 200, "claude name");
  expectStatus(await call("avatar from a run", "PUT", "/api/avatars/qa", { animal: "cat" }, { "x-ckanban-run": `${SLUG}/${a.data.id}` }), 403, "avatar run");
  await call("avatars", "GET", "/api/avatars");
  const sn = await call("snippet", "POST", "/api/snippets", { name: "@greet", text: "hello", scope: SLUG });
  expectStatus(sn, 201, "snippet");
  expectStatus(await call("snippet again", "POST", "/api/snippets", { name: "greet", text: "x", scope: SLUG }), 409, "snippet twice");
  await call("snippet global", "POST", "/api/snippets", { name: "bye", text: "bye now" });
  expectStatus(await call("snippet patch", "PATCH", `/api/snippets/${sn.data.id}`, { text: "hello there" }), 200, "snippet patch");
  await call("snippets", "GET", `/api/snippets?profile=${SLUG}`);

  // The other board goes, with its own snippets.
  await call("other snippet", "POST", "/api/snippets", { name: "away", text: "gone soon", scope: "other-board" });
  expectStatus(await call("delete other board", "DELETE", "/api/profiles/other-board"), 204, "delete board");
  expectStatus(await call("other board gone", "GET", "/api/profiles/other-board"), 404, "board gone");
  if (check) expect(JSON.stringify((await d.api("GET", "/api/snippets")).data)).not.toContain("gone soon");
  await call("tickets", "GET", `${P}/tickets`);
  return steps;
}

/** The data files the writes leave, by path under the data folder (what Bun and Rust must both write). */
function files(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const f = join(dir, n);
      if (statSync(f).isDirectory()) walk(f);
      else out[relative(home, f)] = readFileSync(f, "utf8");
    }
  };
  for (const sub of ["profiles", "attachments"]) if (existsSync(join(home, sub))) walk(join(home, sub));
  for (const f of ["avatars.json", "snippets.json"]) if (existsSync(join(home, f))) out[f] = readFileSync(join(home, f), "utf8");
  // The board's own parent suggestions (R12, a side call in Bun) aren't part of R2a.
  for (const k of Object.keys(out)) if (k.endsWith("side-spend.jsonl")) delete out[k];
  return out;
}

/** Ids, times and generated names replaced by their order of appearance, so two runs of the script compare. */
function normalize(text: string): string {
  const seen = new Map<string, string>();
  const name = (kind: string) => (m: string) => {
    if (!seen.has(m)) seen.set(m, `<${kind}${seen.size}>`);
    return seen.get(m)!;
  };
  return dropRunTemp(text)
    .replace(/t_\d{8}_[a-z0-9]{4}/g, name("ticket"))
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, (m) => (m.startsWith("9999") ? m : "<time>"))
    .replace(/[0-9a-f]{32}\.png/g, name("file"))
    .replace(/"id": ?"[0-9a-z]{8}"/g, name("id"))
    .replace(/^id: [0-9a-z]{8}$/gm, name("id"))
    .replace(/\/private\/tmp\/[^"\n]*|\/tmp\/[^"\n]*|\/private\/var\/[^"\n]*|\/var\/folders\/[^"\n]*/g, "<path>")
    // Bun's linker settles each new ticket (R12): its marks aren't R2a's.
    .replace(/^parentChecked: true\n/gm, "")
    .replace(/^parentSuggestion: null\n/gm, "")
    .replace(/,?"parent(Checked|Suggestion)":(true|null)/g, "");
}

let d: Daemon;
let steps: Step[] = [];

beforeAll(async () => {
  // Bun's recorded ticket bytes predate saved teammate IDs.
  d = await startLegacyDaemon({ before: ({ home }) => seed(home) });
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("board writes without a run", () => {
  test("the script's answers, files and masking", async () => {
    steps = await script(d, true);
    // Saved keys never reach a ticket's files: the body holds the key's variable name (${NAME}), the comments ***.
    const dir = join(d.home, "profiles", SLUG, "tickets");
    for (const id of readdirSync(dir)) {
      for (const f of readdirSync(join(dir, id))) expect(readFileSync(join(dir, id, f), "utf8")).not.toContain(SECRET);
    }
    const comments = readdirSync(dir).flatMap((id) => (existsSync(join(dir, id, "comments.jsonl")) ? [readFileSync(join(dir, id, "comments.jsonl"), "utf8")] : []));
    expect(comments.join("")).toContain('"text":"see ***"');
  }, 60_000);
});

describe("writes as Bun's did", () => {
  test("the same answers and the same bytes in the data folder as Bun (golden/board-writes.json)", async () => {
    const golden = new Golden("board-writes");
    {
      const theirs = steps;
      // Answers by value (key order isn't part of the API); the files below are compared byte for byte.
      const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
        : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x.localeCompare(y)).map(([k, x]) => [k, sorted(x)])) : v;
      for (const s of theirs) golden.match(`step ${s.what}`, { what: s.what, status: s.status, data: normalize(JSON.stringify(sorted(s.data))) });
      const fs = files(d.home);
      // Tickets, comments, the board, avatars and snippets are all in the comparison.
      for (const end of ["ticket.md", "comments.jsonl", "profile.json", "avatars.json", "snippets.json"]) {
        expect({ end, found: Object.keys(fs).some((k) => k.endsWith(end)) }).toEqual({ end, found: true });
      }
      const norm = Object.entries(fs).map(([k, v]) => [normalize(k), normalize(v)] as const).sort(([x], [y]) => x.localeCompare(y));
      golden.match("files", norm.map(([k]) => k));
      for (const [k, v] of norm) golden.match(`file ${k}`, v);
      golden.done();
    }
  }, 120_000);
});

test("a fresh board saves Design with its first Team default and rejects unknown kinds", async () => {
  const fresh = await startDaemon();
  const board = "/api/profiles/fresh";
  try {
    await until(() => existsSync(join(fresh.home, "bots-v1/active/index.json")), 30_000, "published bot registry");
    expect((await fresh.api("POST", "/api/profiles", { name: "Fresh", path: fresh.project })).status).toBe(201);
    expect((await fresh.api("GET", board + "/teammates")).data.needsFirst).toBe(true);
    expect(await fresh.api("POST", board + "/tickets", { title: "Early" })).toMatchObject({
      status: 409, data: { error: "Choose a saved teammate in Team" },
    });
    const first = await fresh.api("POST", board + "/teammates/first", { ai: "claude", name: "Pip" });
    expect(first.status).toBe(201);
    expect(first.data.default).toMatch(/^[0-9a-f]{32}$/);
    const made = await fresh.api("POST", board + "/tickets", { title: "Layout", kind: "design" });
    expect(made.status).toBe(201);
    const saved = join(fresh.home, "profiles", "fresh", "tickets", made.data.id, "ticket.md");
    expect(parseTicketFile(readFileSync(saved, "utf8")).meta).toMatchObject({ kind: "design", teammate: first.data.default });
    expect(await fresh.api("POST", board + "/tickets", { title: "Unknown", kind: "nope" })).toMatchObject({
      status: 400, data: { error: "kind must be one of explore, design, build, test, review, fix, group, round, with_you" },
    });
  } finally {
    await fresh.stop();
  }
}, 60_000);

test("Board settings refuses a folder that isn't there, and still saves the rest when the saved one has gone", async () => {
  const d = await startDaemon();
  const board = "/api/profiles/shop";
  const saved = () => JSON.parse(readFileSync(join(d.home, "profiles", "shop", "profile.json"), "utf8"));
  try {
    expect((await d.api("POST", "/api/profiles", { name: "Shop", path: d.project })).status).toBe(201);
    const before = readFileSync(join(d.home, "profiles", "shop", "profile.json"), "utf8");
    const missing = join(d.project, "nowhere");
    const file = join(d.project, "list.txt");
    writeFileSync(file, "one\n");
    // Refused as a whole: the other settings sent with it aren't saved either.
    for (const path of [missing, file, "", "~/ck-no-such-folder"]) {
      const r = await d.api("PATCH", board, { path, stallMinutes: 33 });
      expect({ path, status: r.status }).toEqual({ path, status: 400 });
      expect(r.data.error).toStartWith("path is not a directory: ");
      expect(readFileSync(join(d.home, "profiles", "shop", "profile.json"), "utf8")).toBe(before);
    }
    // "~" is the home folder here too (as when a board is made); spaces around a path go.
    const home = await d.api("PATCH", board, { path: "~" });
    expect(home.status).toBe(200);
    expect(home.data.path).toStartWith("/");
    expect(saved().path).toBe(home.data.path);
    const moved = join(d.project, "moved");
    mkdirSync(moved);
    expect((await d.api("PATCH", board, { path: ` ${moved} ` })).data.path).toBe(moved);
    // Gone since: sending it back unchanged with another setting still saves that one.
    rmSync(moved, { recursive: true });
    const other = await d.api("PATCH", board, { path: moved, stallMinutes: 33 });
    expect(other.status).toBe(200);
    expect(saved()).toMatchObject({ path: moved, stallMinutes: 33 });
    expect((await d.api("PATCH", board, { path: d.project })).data.path).toBe(d.project);
  } finally {
    await d.stop();
  }
}, 60_000);

test("a board's own default teammate and review row outlive a save of Board settings, and each place saves its own part", async () => {
  const d = await startDaemon();
  const board = "/api/profiles/shop";
  const file = join(d.home, "profiles", "shop", "profile.json");
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30_000, "published bot registry");
    expect((await d.api("POST", "/api/profiles", { name: "Shop", path: d.project })).status).toBe(201);
    const pip = (await d.api("POST", board + "/teammates/first", { ai: "claude", name: "Pip" })).data.default;
    // Team, on this board: its own default teammate, a review row and a model.
    const team = async () => (await d.api("GET", board + "/teammates")).data;
    const t = await team();
    const expected = { coreRevision: t.coreRevision, default: t.default, boardOverride: t.boardOverride };
    expect((await d.api("POST", board + "/teammates/default", { name: pip, scope: "board", expected })).status).toBe(200);
    expect((await d.api("PATCH", board, { model: "opus", taskModels: { review: { teammate: pip } }, expectedTaskModels: null })).status).toBe(200);
    const before = JSON.parse(readFileSync(file, "utf8"));
    const own = await team();
    expect([own.boardOverride, before.taskModels.review.teammate, before.model]).toEqual([pip, pip, "opus"]);
    // Board settings sends only what changed there.
    expect((await d.api("PATCH", board, { name: "Shop 2", stallMinutes: 30 })).status).toBe(200);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...before, name: "Shop 2", stallMinutes: 30 });
    expect((await team()).boardOverride).toBe(pip);
    // And Team's next save leaves Board settings' alone.
    expect((await d.api("PATCH", board, { taskModels: null, expectedTaskModels: before.taskModels })).status).toBe(200);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ name: "Shop 2", stallMinutes: 30, model: "opus", path: before.path });
  } finally {
    await d.stop();
  }
}, 60_000);
