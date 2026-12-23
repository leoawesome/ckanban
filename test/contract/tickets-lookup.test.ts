// Outside-in contract: POST /api/tickets/lookup, ticket ids (as found in any text) to their board, board name, title
// and status, on boards written straight into the data folder. Found ids, an id on a second board, the same id on two
// boards (the request's board wins, else the first board), a ticket added after the start, unknown, malformed and
// path-trick ids, the cap of 100 and the 400s.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";

let d: Daemon;

function board(home: string, project: string, slug: string, name: string, created: string): void {
  mkdirSync(join(home, "profiles", slug, "tickets"), { recursive: true });
  // The board's folder doesn't exist, so no run of its tickets ever starts.
  writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name, slug, path: join(project, "gone"), baseBranch: "", model: null, createdAt: created }, null, 2) + "\n");
}

function ticket(home: string, slug: string, id: string, title: string, status: string): void {
  const dir = join(home, "profiles", slug, "tickets", id);
  mkdirSync(dir, { recursive: true });
  const at = "2026-11-01T08:00:00.000Z";
  writeFileSync(join(dir, "ticket.md"), `---\nid: ${id}\ntitle: ${JSON.stringify(title)}\nstatus: ${status}\nmode: interview\norder: 1\ncreatedAt: "${at}"\nupdatedAt: "${at}"\n---\nbody\n`);
}

beforeAll(async () => {
  d = await startDaemon({
    before: ({ home, project }) => {
      board(home, project, "first", "First board", "2026-10-01T00:00:00.000Z");
      board(home, project, "second", "Second board", "2026-10-02T00:00:00.000Z");
      ticket(home, "first", "t_20261101_aaa1", "Fix the login page", "planning");
      ticket(home, "second", "t_20261101_bbb2", "Write the docs", "done");
      ticket(home, "first", "t_20261101_both", "On the first board", "backlog");
      ticket(home, "second", "t_20261101_both", "On the second board", "review");
    },
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const lookup = (body: unknown) => d.api("POST", "/api/tickets/lookup", body);

test("finds ids on every board with board, board name, title and status", async () => {
  const r = await lookup({ ids: ["t_20261101_aaa1", "t_20261101_bbb2", "t_20261101_none"] });
  expect(r.status).toBe(200);
  expect(r.data).toEqual({
    tickets: {
      t_20261101_aaa1: { board: "first", boardName: "First board", title: "Fix the login page", status: "planning" },
      t_20261101_bbb2: { board: "second", boardName: "Second board", title: "Write the docs", status: "done" },
    },
  });
});

test("an id on two boards: the request's board, else the first board in list order", async () => {
  expect((await lookup({ ids: ["t_20261101_both"] })).data.tickets.t_20261101_both.board).toBe("first");
  const r = await lookup({ ids: ["t_20261101_both"], board: "second" });
  expect(r.data.tickets.t_20261101_both).toEqual({ board: "second", boardName: "Second board", title: "On the second board", status: "review" });
  expect((await lookup({ ids: ["t_20261101_both"], board: "nope" })).data.tickets.t_20261101_both.board).toBe("first");
});

test("a ticket written after the start is found", async () => {
  ticket(d.home, "second", "t_20261102_late", "Came later", "ready");
  const r = await lookup({ ids: ["t_20261102_late"] });
  expect(r.data.tickets.t_20261102_late).toEqual({ board: "second", boardName: "Second board", title: "Came later", status: "ready" });
});

test("malformed ids and path tricks are dropped; repeats answered once", async () => {
  const r = await lookup({
    ids: ["../first/tickets/t_20261101_aaa1", "t_20261101_aaa1/../t_20261101_aaa1", "T_20261101_AAA1", "t_2026110_aaa1", "", 42, null, { id: "x" }, "t_20261101_aaa1", "t_20261101_aaa1"],
  });
  expect(r.status).toBe(200);
  expect(Object.keys(r.data.tickets)).toEqual(["t_20261101_aaa1"]);
  expect((await lookup({ ids: ["..", "../../profile.json", "t_20261101_aaa1\u0000"] })).data).toEqual({ tickets: {} });
});

test("at most 100 ids per request; the rest are ignored", async () => {
  const filler = Array.from({ length: 100 }, (_, i) => `t_20260101_f${i}`);
  const r = await lookup({ ids: [...filler, "t_20261101_aaa1"] });
  expect(r.status).toBe(200);
  expect(r.data).toEqual({ tickets: {} });
  // Repeats don't use up the 100.
  const again = await lookup({ ids: [...Array(150).fill("t_20260101_f0"), "t_20261101_aaa1"] });
  expect(Object.keys(again.data.tickets)).toEqual(["t_20261101_aaa1"]);
});

test("400 when the body isn't JSON or has no ids array", async () => {
  const bad = await fetch(`${d.url}/api/tickets/lookup`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  expect(bad.status).toBe(400);
  for (const body of [{}, { ids: "t_20261101_aaa1" }, [], "x", null]) {
    const r = await lookup(body);
    expect(r.status).toBe(400);
    expect(typeof r.data.error).toBe("string");
  }
  expect((await lookup({ ids: [] })).data).toEqual({ tickets: {} });
});
