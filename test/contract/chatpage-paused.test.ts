/** A ticket at a usage limit in the Chat page's list and in the teammate's search (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Daemon, FAKE_CODEX, until } from "./daemon";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { startMcp } from "./mcp";
import { seed } from "./others-chat";
import { view } from "./runs";
import { asUser } from "./user-browser";

const LATER = "2099-01-01T05:05:00.000Z", SOONER = "2098-01-01T05:05:00.000Z";
const id = (n: string) => `t_20261201_${n}`;
const limit = (l: object) => `outcome: limit\nlimit: ${JSON.stringify(l)}\n`;
let d: Daemon;
beforeAll(async () => {
  d = await startRoomDaemon({
    before({ home, project }) {
      mkdirSync(join(home, "profiles/one"), { recursive: true });
      writeFileSync(join(home, "profiles/one/profile.json"), JSON.stringify({ name: "ONE", slug: "one", path: project, createdAt: "2026-09-01T08:00:00.000Z" }));
      mkdirSync(join(home, "chat-page"));
      writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "one" }));
      mkdirSync(join(home, "chat-page/one", defaultId), { recursive: true });
      writeFileSync(join(home, "chat-page/one", defaultId, "2026-12.jsonl"), JSON.stringify({ uuid: "l1", ms: Date.parse("2026-12-01T08:00:00.000Z"), at: "2026-12-01T08:00:00.000Z", what: "stuck", board: "one", ticketId: id("auto"), title: "Rose boxes", text: "", key: null }) + "\n");
      const put = (n: string, title: string, extra: string) => seed(home, "one", id(n), title, extra);
      put("auto", "Rose boxes", `status: review\n${limit({ auto: true, resetAt: LATER })}`);
      put("pick", "Gift wrap", `status: review\n${limit({ auto: false, resetAt: LATER })}`);
      put("wait", "Tulips", `status: ready\nwaitsForAi: ${JSON.stringify({ provider: "claude", why: "Wait", limit: true, userSet: true, resetAt: LATER })}\n`);
      put("main", "Spring shop", `status: in_progress\nmain: true\nplan: ${JSON.stringify({ state: "running" })}\n`);
      put("tsk1", "Window", `status: review\ntool: true\npartOf: ${id("main")}\nparentId: ${id("main")}\n${limit({ auto: true, resetAt: SOONER })}`);
      // Only the user carries a paused plan on.
      put("held", "Autumn shop", `status: in_progress\nmain: true\nplan: ${JSON.stringify({ state: "paused" })}\n`);
      put("tsk2", "Door", `status: review\ntool: true\npartOf: ${id("held")}\nparentId: ${id("held")}\n${limit({ auto: true, resetAt: SOONER })}`);
      // Codex really is signed out: else the board's next look at the waiting tickets starts it.
      writeFileSync(join(dirname(home), "codex-state.json"), JSON.stringify({ signedOut: true }));
      put("signin", "Ferns", `status: ready\nwaitsForAi: ${JSON.stringify({ provider: "codex", why: "Codex isn't signed in, the run waits", limit: false, userSet: true, resetAt: null })}\n`);
      put("idle", "Ribbons", "status: backlog\n");
      put("over", "Vases", `status: done\ndoneAt: 2026-12-01T08:00:00.000Z\n${limit({ auto: true, resetAt: LATER })}`);
    },
  });
}, 60_000);
afterAll(() => d?.stop(), 30_000);

test("one that goes on by itself is in the list once, as waiting with its time, and nothing calls the user for it", async () => {
  const { tickets } = (await d.api("GET", "/api/chat-page/tickets?since=2026-12-02T00:00:00.000Z")).data;
  const rows = tickets.map((t: any) => [t.title, t.state, t.rests]).sort();
  expect(rows).toEqual([
    ["Gift wrap", "stuck", { until: LATER, auto: false }],
    ["Rose boxes", "waiting", { until: LATER, auto: true }],
    // Its task rests: the card on the board says so.
    ["Spring shop", "waiting", { until: SOONER, auto: true }],
    ["Tulips", "waiting", { until: LATER, auto: true }],
  ]);
  expect(tickets.find((t: any) => t.id === id("auto"))).toMatchObject({ label: null, ask: null, answer: null, status: "review" });
  const inbox = (await d.api("GET", "/api/inbox")).data;
  expect(inbox.map((r: any) => r.id)).toEqual([id("pick")]);
});

test("the command bar's rows say which one goes on by itself, and only of a ticket stopped by the limit itself", async () => {
  const rows = (await d.api("GET", "/api/tickets?scope=open")).data;
  // Spring shop itself isn't stopped: only its task is, and the board places each card by its own limit. Autumn shop's task too.
  expect(rows.filter((r: any) => r.restsAtLimit).map((r: any) => r.title).sort()).toEqual(["Door", "Rose boxes", "Window"]);
  expect(rows.filter((r: any) => "restsAtLimit" in r && r.restsAtLimit !== true)).toEqual([]);
});

test("a teammate's last line about a ticket names it, so the page can say how it is now", async () => {
  expect((await asUser(d.url, "GET", "/api/chat-page")).data.chats[0].last).toMatchObject({ from: "board", what: "stuck", text: "Rose boxes", board: "one", ticketId: id("auto") });
});

test("the search over all boards says it in the state", async () => {
  const mcp = await startMcp(d, { env: { TZ: "UTC" } });
  try {
    const lines = (await mcp.call("list_tickets", { allBoards: true })).text.split("\n");
    const state = (n: string) => /\[(.*?)\]/.exec(lines.find((l) => l.includes(`  ${id(n)}  `))!)![1];
    expect([state("auto"), state("pick"), state("idle")]).toEqual(["review, paused until 2099-01-01 05:05, goes on by itself", 'review, "Limit hit", over at 2099-01-01 05:05', "backlog"]);
  } finally { await mcp.close(); }
});

test("a failed sign-in check leaves a sign-in wait alone even when a usage wait clears", async () => {
  const wait = { provider: "codex", why: "Codex isn't signed in, the run waits", limit: false, userSet: true, resetAt: null };
  const board = await startRoomDaemon({
    env: { CKANBAN_TICK_MS: "200" },
    stubs: { codex: `#!/bin/sh
[ -f "$FAKE_CODEX_STATE" ] || exit 1
exec "${process.execPath}" "${FAKE_CODEX}" "$@"
` },
    before({ home, project }) {
      mkdirSync(join(home, "profiles/one"), { recursive: true });
      writeFileSync(join(home, "profiles/one/profile.json"), JSON.stringify({ name: "ONE", slug: "one", path: project, createdAt: "2026-09-01T08:00:00.000Z" }));
      const put = (key: string, title: string, w: object) => seed(home, "one", id(key), title, `status: ready\nwaitsForAi: ${JSON.stringify(w)}\n`);
      put("signin", "Ferns", wait);
      put("usage", "Lilies", { provider: "codex", why: "Usage limit", limit: true });
    },
  });
  try {
    const providers = (await board.api("GET", "/api/providers")).data;
    expect(providers.find((p: any) => p.id === "codex")).toMatchObject({ installed: true, signedIn: null });
    await until(async () => !(await view(board, "one", id("usage"))).waitsForAi, 15_000, "the board to check waiting tickets");
    expect(await view(board, "one", id("signin"))).toMatchObject({ status: "ready", waitsForAi: wait });
    writeFileSync(board.env.FAKE_CODEX_STATE!, "{}");
    const refreshed = (await board.api("POST", "/api/providers/refresh", {})).data;
    expect(refreshed.find((p: any) => p.id === "codex").signedIn).toBe(true);
    await until(async () => !(await view(board, "one", id("signin"))).waitsForAi, 15_000, "sign-in to free the ticket");
  } finally { await board.stop(); }
}, 60_000);
