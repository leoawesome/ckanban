// Outside-in contract: `ckanban mcp`, the stdio MCP server (contracts/cli.md section 6). It starts the server as its
// own program against a contract-test daemon, does the MCP handshake, checks tools/list against the "Tool arguments"
// table in cli.md, and calls tools from every group, checking each answer and its effect on the daemon over HTTP.
// "In a run" calls set CKANBAN_TICKET the way the board does for a run's MCP server, to reach the run-only tools and
// the refusals a run gets. The command is MCP_CMD in mcp.ts (CKANBAN_CONTRACT_MCP overrides it).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultId, fixtureBot } from "./huddle-bots";
import { type Daemon, FAKE_CLAUDE, until } from "./daemon";
import { notLive } from "./files";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { type Mcp, startMcp } from "./mcp";

const SLUG = "mcp";
const P = `/api/profiles/${SLUG}`;
let d: Daemon;
/** The user's own Claude: no board run. */
let user: Mcp;
/** A board run of `host`. */
let run: Mcp;
/** A Claude session outside the board with no board variable at all (CKANBAN_OUTPUT_DIR alone is an ask_ticket fork). */
let outside: Mcp;
let host: string;
let outDir: string;

const newTicket = async (title: string, extra: Record<string, unknown> = {}): Promise<string> => {
  const r = await d.api("POST", `${P}/tickets`, { title, ...extra });
  expect(r.status).toBe(201);
  return r.data.id;
};
const ticket = async (id: string) => (await d.api("GET", `${P}/tickets/${id}`)).data;

beforeAll(async () => {
  // `claude mcp list` has one online tool that nobody signed in to, for ask_connection.
  const list = `if [ "$1 $2" = "mcp list" ]; then echo "rose-notes: https://notes.example.com/mcp (HTTP) - ! Needs authentication"; exit 0; fi`;
  d = await startDaemon({ stubs: { claude: `#!/bin/sh\n${list}\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n` } });
  expect((await d.api("POST", "/api/profiles", { name: "Mcp", path: d.project })).status).toBe(201);
  host = await newTicket("Host ticket");
  outDir = join(d.home, "..", "artifact-out");
  // MCP_TOOL_TIMEOUT keeps the artifact helper's wait short; CKANBAN_OUTPUT_DIR is where publish_artifact saves pages.
  const env = { MCP_TOOL_TIMEOUT: "6000", CKANBAN_OUTPUT_DIR: outDir };
  user = await startMcp(d, { env });
  run = await startMcp(d, { env: { ...env, CKANBAN_TICKET: `${SLUG}/${host}` } });
  outside = await startMcp(d, { env: { MCP_TOOL_TIMEOUT: "6000" } });
}, 60_000);

afterAll(async () => {
  await user?.close();
  await run?.close();
  await outside?.close();
  await d?.stop();
}, 30_000);

describe("protocol", () => {
  test("initialize echoes a known protocol version, else answers the newest", async () => {
    const m = await startMcp(d, { init: false });
    try {
      const old = await m.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
      expect(old.jsonrpc).toBe("2.0");
      expect(old.result).toMatchObject({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "ckanban" } });
      expect(typeof old.result.serverInfo.version).toBe("string");
      expect(old.result.instructions).toContain("ckanban board");
      const odd = await m.request("initialize", { protocolVersion: "1999-01-01" });
      expect(odd.result.protocolVersion).toBe("2025-06-18");
    } finally {
      await m.close();
    }
  });

  test("ping, unknown methods, notifications, bad JSON and batches", async () => {
    expect((await user.request("ping")).result).toEqual({});
    const unknown = await user.request("nope/method");
    expect(unknown.error).toEqual({ code: -32601, message: "method not found: nope/method" });
    // A notification gets no reply: the next line out is the ping's.
    user.send(JSON.stringify({ jsonrpc: "2.0", method: "nope/notification" }));
    user.send(JSON.stringify({ jsonrpc: "2.0", id: "after-note", method: "ping" }));
    expect((await user.reply("after-note")).result).toEqual({});
    user.send("{not json");
    expect(await user.reply(null)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    user.send(JSON.stringify([{ jsonrpc: "2.0", id: "b1", method: "ping" }, { jsonrpc: "2.0", id: "b2", method: "ping" }]));
    expect((await user.reply("b1")).result).toEqual({});
    expect((await user.reply("b2")).result).toEqual({});
  });

  test("an unknown tool is an error result, not a JSON-RPC error", async () => {
    const r = await user.call("no_such_tool");
    expect(r).toMatchObject({ isError: true, text: "unknown tool no_such_tool" });
    expect(r.raw.content).toEqual([{ type: "text", text: "unknown tool no_such_tool" }]);
  });
});

/** The "Tool arguments" table in contracts/cli.md: [tool, arguments cell, read-only]. */
function docTools(): { name: string; args: string; readOnly: boolean }[] {
  const doc = readFileSync(resolve(import.meta.dir, "..", "..", "contracts", "cli.md"), "utf8");
  const start = doc.indexOf("### Tool arguments");
  expect(start).toBeGreaterThan(0);
  const section = doc.slice(start, doc.indexOf("\n## ", start));
  return [...section.matchAll(/^\| `([a-z_]+)` \| (.*) \| (yes)? \|$/gm)].map((m) => ({ name: m[1], args: m[2], readOnly: m[3] === "yes" }));
}

/** One schema property in the table's words: `name`* type (enum). */
function argText(name: string, v: any, required: boolean): string {
  const type = Array.isArray(v.type) ? v.type.join("\\|") : v.type === "array" ? `${v.items?.type ?? "any"}[]` : v.type;
  return `\`${name}\`${required ? "*" : ""} ${type}${v.enum ? ` (${v.enum.join("\\|")})` : ""}`;
}

describe("tools/list", () => {
  test("names, argument schemas and read-only hints match contracts/cli.md", async () => {
    const doc = docTools();
    const names = (r: any) => r.result.tools.map((t: any) => t.name);
    // The same tools everywhere: the daemon checks who is calling, not the list.
    expect(names(await outside.request("tools/list"))).toEqual(doc.map((t) => t.name));
    const chat = await startMcp(d, { env: { CKANBAN_TICKET: `${SLUG}/${host}`, CKANBAN_TEAM_TOKEN: "not-a-live-pass" } });
    const r = await chat.request("tools/list").finally(() => chat.close());
    const tools: any[] = r.result.tools;
    expect(names(r)).toEqual(doc.map((t) => t.name));
    const count = readFileSync(resolve(import.meta.dir, "..", "..", "contracts", "cli.md"), "utf8").match(/(\d+) tools in total/)?.[1];
    expect(Number(count)).toBe(tools.length);
    for (const t of tools) {
      const row = doc.find((x) => x.name === t.name)!;
      expect(typeof t.description).toBe("string");
      expect(t.description.length).toBeGreaterThan(0);
      expect(t.inputSchema.type).toBe("object");
      const req: string[] = t.inputSchema.required ?? [];
      if (t.inputSchema.required !== undefined) expect(req.length).toBeGreaterThan(0);
      for (const k of req) expect(Object.keys(t.inputSchema.properties)).toContain(k);
      const args = Object.entries(t.inputSchema.properties).map(([k, v]) => argText(k, v, req.includes(k))).join(", ") || "none";
      expect({ tool: t.name, args }).toEqual({ tool: t.name, args: row.args });
      if (row.readOnly) expect({ tool: t.name, annotations: t.annotations }).toEqual({ tool: t.name, annotations: { readOnlyHint: true } });
      else expect({ tool: t.name, annotations: t.annotations }).toEqual({ tool: t.name, annotations: undefined });
    }
  });
});

describe("an ask_ticket answer (CKANBAN_ASK)", () => {
  test("lists only the four reading tools, keeps to its ticket, and a pass with no live answer reads nothing", async () => {
    const target = await newTicket("Asked about");
    const ask = await startMcp(d, { env: { MCP_TOOL_TIMEOUT: "6000", CKANBAN_ASK: `${SLUG}/${target}/not-a-live-pass` } });
    try {
      const tools = (await ask.request("tools/list")).result.tools.map((t: any) => t.name);
      expect(tools).toEqual(["get_ticket", "get_family", "search_chat", "read_chat"]);
      const other = await ask.call("create_ticket", { title: "x" });
      expect(other.isError).toBe(true);
      expect(other.text).toContain("doesn't work in an ask_ticket answer");
      const elsewhere = await ask.call("get_ticket", { id: host });
      expect(elsewhere.text).toBe(`this ask_ticket answer may only read ticket ${target}, not ${host}`);
      expect((await ask.call("get_ticket", { id: target, profile: "another" })).text).toBe(`this ask_ticket answer may only read board ${SLUG}`);
      // The daemon refuses a pass no live answer holds, even for its own ticket.
      const own = await ask.call("get_ticket", { id: target });
      expect(own.isError).toBe(true);
      expect(own.text).toContain("has ended");
    } finally {
      await ask.close();
    }
  });
});

describe("tickets group", () => {
  test("list_profiles, list_tickets, get_ticket, get_family", async () => {
    const profiles = await user.call("list_profiles");
    expect(profiles.isError).toBe(false);
    expect(profiles.text).toContain(`${SLUG}  (Mcp, ${d.project})`);

    const id = await newTicket("Listed one", { body: "Some words" });
    const list = await user.call("list_tickets", { query: "Listed" });
    expect(list.isError).toBe(false);
    expect(list.text).toContain(`${id}  [backlog]  Listed one`);
    const all = await user.call("list_tickets");
    expect(all.text).toContain(`${host}  [backlog]  Host ticket`);

    const shown = await user.call("get_ticket", { id });
    expect(shown.text).toStartWith(`Listed one\nid: ${id}\nstatus: backlog\nmode: interview`);
    expect(shown.text).toContain("Some words");
    expect((await user.call("get_ticket", { id: "t_20200101_none" })).isError).toBe(true);
    // The board is found from the working folder; elsewhere `profile` names it.
    const elsewhere = await startMcp(d, { cwd: d.home });
    try {
      expect((await elsewhere.call("get_ticket", { id, profile: SLUG })).text).toStartWith("Listed one");
    } finally {
      await elsewhere.close();
    }

    expect((await user.call("get_family", { id })).text).toBe(`${id} has no linked tickets yet: it is not part of a family.`);
  });

  test("create_ticket, update_ticket and suggest_tags change the ticket", async () => {
    const created = await user.call("create_ticket", { title: "Made by MCP", body: "## Goal\nTest it.", tags: ["Post"], mode: "auto" });
    expect(created.isError).toBe(false);
    const id = created.text.match(/(t_\d{8}_\w+)/)![1];
    expect(created.text).toBe(`Created main ticket ${id} on board ${SLUG} in backlog (auto mode): Made by MCP`);
    expect(await ticket(id)).toMatchObject({ id, title: "Made by MCP", body: "## Goal\nTest it.", status: "backlog", mode: "auto", tags: ["post"] });

    await user.call("update_ticket", { id, addTags: ["Met", "post"] });
    expect((await ticket(id)).tags).toEqual(["post", "met"]);
    const updated = await user.call("update_ticket", { id, title: "Renamed by MCP", tags: [] });
    expect(updated.text).toBe(`Updated ${id}: ${id}  [backlog]  Renamed by MCP`);
    expect(await ticket(id)).toMatchObject({ title: "Renamed by MCP", tags: [] });

    // Tracking only: the AI turns it on and off.
    const tracked = await user.call("update_ticket", { id, tracking: true });
    expect(tracked.isError).toBe(false);
    expect((await ticket(id)).tracking).toMatchObject({ on: true });
    await user.call("update_ticket", { id, tracking: false });
    expect((await ticket(id)).tracking ?? null).toBeNull();

    const suggested = await user.call("suggest_tags", { id, tags: ["later"] });
    expect(suggested.text).toBe(`Suggested #later on ${id}: the user keeps or drops them on the board.`);
    expect((await ticket(id)).suggestedTags).toEqual(["later"]);

    expect((await user.call("create_ticket", { title: "" })).text).toBe("title is required");
  });

  test("create_ticket refused for a missing design says that no ticket was created", async () => {
    const title = "New screen for refunds";
    const refused = await user.call("create_ticket", { title, body: "## Target design\nUser skipped mockups. Agreed design: tbd.", status: "ready" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("No ticket was created: the user skipped mockups");
    expect(refused.text).not.toContain("Still in Planning");
    expect((await user.call("list_tickets", { query: title })).text).not.toContain("t_2");

    // A ticket that is there keeps the old words, and the design counts in the middle of a line.
    const id = await newTicket(title, { status: "backlog", body: "Screen changes: yes" });
    const moved = await user.call("move_ticket", { id, status: "ready" });
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain("Still in Planning: ");
    const made = await user.call("create_ticket", {
      title, status: "ready", mode: "auto", body: "## Target design\nLeo decided. User skipped mockups. Agreed design: the list keeps its look.\n\n## Scope\nScreen changes: yes",
    });
    expect(made.isError).toBe(false);
  });

  test("update_ticket sets model and effort for the user's own AI, not from a run that ended", async () => {
    const id = await newTicket("Model pick");
    expect((await user.call("update_ticket", { id, model: "sonnet", effort: "low" })).isError).toBe(false);
    expect(await ticket(id)).toMatchObject({ model: "sonnet", effort: "low" });
    expect((await user.call("update_ticket", { id, effort: "huge" })).isError).toBe(true);
    const refused = await run.call("update_ticket", { id, model: "opus" });
    expect(refused.isError).toBe(true);
    expect(await ticket(id)).toMatchObject({ model: "sonnet", effort: "low" });
    expect((await user.call("update_ticket", { id, model: "", effort: "" })).isError).toBe(false);
    const cleared = await ticket(id);
    expect([cleared.model ?? null, cleared.effort ?? null]).toEqual([null, null]);
  });

  test("get_usage answers with today's spend, also when the plan can't be read", async () => {
    const r = await run.call("get_usage");
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^Claude plan usage/);
    expect(r.text).toContain("Spend today on all boards, at API prices: $");
  });

  test("review keeps the sent line comments and answer_review marks them, from the ticket's own run", async () => {
    const one = { id: "c_a1", path: "src/a.ts", line: 3, code: "x()", text: "Rename this", state: "sent" };
    const two = { ...one, id: "c_b2", line: 9, text: "Log it" };
    const set = await d.api("PATCH", `${P}/tickets/${host}`, { review: [one, { ...two, extra: true }] });
    expect(set.status).toBe(200);
    expect(set.data.review).toEqual([one, two]);
    expect((await d.api("PATCH", `${P}/tickets/${host}`, { review: [{ ...one, line: 0 }] })).status).toBe(400);
    expect((await d.api("PATCH", `${P}/tickets/${host}`, { review: [one], title: "x" })).status).toBe(400);
    expect((await d.api("PATCH", `${P}/tickets/${host}`, { review: [] }, { "x-ckanban-run": `${SLUG}/${host}` })).status).toBe(403);

    const answered = await run.call("answer_review", { answers: [{ id: "c_a1", fixed: true, note: "Renamed to y()" }, { id: "c_b2", fixed: false, note: "Needs a logger" }, { id: "c_zz", fixed: true }] });
    expect(answered.text).toBe(`Answered on ${host}: 1 fixed, 1 open. The Changes tab shows each comment's state. Not found (check the ids in the review message): c_zz.`);
    expect((await ticket(host)).review).toEqual([{ ...one, state: "fixed", note: "Renamed to y()" }, { ...two, state: "open", note: "Needs a logger" }]);
    expect((await run.call("answer_review", { answers: [] })).text).toBe("answers must list at least one { id, fixed, note } entry");
    // Another ticket's run can't answer them.
    const other = await newTicket("Other run");
    expect((await d.api("PATCH", `${P}/tickets/${host}`, { reviewAnswers: [{ id: "c_a1", fixed: false }] }, { "x-ckanban-run": `${SLUG}/${other}` })).status).toBe(403);
    // The user reopens one.
    const reopened = await d.api("PATCH", `${P}/tickets/${host}`, { reviewAnswers: [{ id: "c_a1", fixed: false }] });
    expect(reopened.data.review[0]).toEqual({ ...one, state: "open" });
    expect((await d.api("PATCH", `${P}/tickets/${host}`, { review: null })).data.review).toBe(null);
  });

  test("search_chat and read_chat find a chat message", async () => {
    const id = await newTicket("Chatty");
    expect((await d.api("POST", `${P}/tickets/${id}/chat`, { text: "the staging password lives in the vault" })).status).toBeLessThan(300);
    const found = await until(async () => {
      const r = await user.call("search_chat", { query: "staging vault", ticket: id });
      return r.text.startsWith("1 message") ? r : null;
    }, 15_000, "the chat message to be searchable");
    expect(found.text).toContain("the staging password lives in the vault");
    const ref = found.text.match(/\[([^\]]+:\d+)\]/)![1];
    const read = await user.call("read_chat", { ref });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("the staging password lives in the vault");

    const noTicket = await user.call("search_chat", { query: "x" });
    expect(noTicket).toMatchObject({ isError: true, text: "outside a board run, say which ticket's chat to search (ticket)" });
    // In a run it searches the run's own ticket.
    expect((await run.call("search_chat", { query: "nothing-like-this" })).text).toStartWith(`No messages in ${host}'s chat have all of: nothing-like-this.`);
  });
});

describe("workflow group", () => {
  test("move_ticket, update_status, gather_tickets and plan_control", async () => {
    const id = await newTicket("To move");
    expect((await user.call("move_ticket", { id, status: "done" })).text).toBe(`Moved ${id} to done.`);
    expect((await ticket(id)).status).toBe("done");

    const top = await newTicket("A feature");
    const status = await user.call("update_status", { id: top, goal: "Ship the thing." });
    expect(status.text).toStartWith(`Updated the status of "A feature" (${top}). The whole status now:`);
    expect(status.text).toContain("## Goal\n\nShip the thing.");
    const saved = await d.api("GET", `${P}/tickets/${top}/status`);
    expect(saved.status).toBe(200);
    expect(saved.data.topId).toBe(top);
    expect(JSON.stringify(saved.data.sections)).toContain("Ship the thing.");
    expect((await user.call("update_status", { id: top })).text).toBe("nothing to update: pass goal, done, broken, waitingOnYou, nextStep, prNotes or prs");

    const part = await newTicket("A part");
    const gathered = await user.call("gather_tickets", { id: top, tickets: [{ id: part }] });
    expect(gathered.text).toBe(`Gathered 1:\n- ${part}  [backlog]  A part`);
    expect((await ticket(part)).partOf).toBe(top);

    const plan = await user.call("plan_control", { id: top, action: "start" });
    expect(plan).toMatchObject({ isError: true, text: "can't start the plan: this ticket has no tool tickets to run" });
    expect((await user.call("plan_control", { id: top, action: "pause" })).text).toBe("this ticket has no plan");
  });

  test("follow_up, cancel_follow_up, notify_user and devices work on the run's own ticket", async () => {
    const set = await run.call("follow_up", { note: "Check for a reply", after: "2h", cancelOnReply: false });
    expect(set.text).toStartWith("Follow-up set: the board wakes this conversation at ");
    const t = await ticket(host);
    expect(t.followUp).toMatchObject({ note: "Check for a reply", cancelOnReply: false });
    expect(Date.parse(t.followUp.dueAt) - Date.now()).toBeGreaterThan(110 * 60_000);
    // One the user's next message cancels: the AI is told to set it again when it is still needed.
    const again = "A message from the user in this chat cancels it: if the check is still needed after that message, set it again in the same reply.";
    expect(set.text).not.toContain(again);
    expect((await run.call("follow_up", { note: "Check for a reply", after: "2h" })).text).toEndWith(` (local time). ${again}`);

    expect((await run.call("cancel_follow_up", { reason: "Got the reply" })).text).toBe("Stopped following up. The card says so with your reason.");
    expect((await ticket(host)).followUp ?? null).toBeNull();

    const note = await run.call("notify_user", { message: "Pick A or B so I can go on." });
    // Default notification settings: a run's message goes to the helper.
    expect(note.text).toBe("Passed on: the teammate that watches the alerts tells the user (at once when it is urgent, else in its next summary). It is logged on the ticket.");

    const took = await run.call("take_devices", { names: ["contract-dev"] });
    expect(took.text).toStartWith("You have contract-dev now.");
    const dev = (await d.api("GET", "/api/devices")).data.find((x: any) => x.name === "contract-dev");
    expect(JSON.stringify(dev.using)).toContain(host);
    expect((await run.call("release_devices", {})).text).toBe("Let go of contract-dev.");
    const after = (await d.api("GET", "/api/devices")).data.find((x: any) => x.name === "contract-dev");
    expect(after?.using ?? []).toEqual([]);
  });

  test("set_note writes Claude's one-line note on its own card, and clears it", async () => {
    const set = await run.call("set_note", { text: "  Built the tool;\n next: the card line " });
    expect(set.text).toBe(`The card of ${host} now shows: Built the tool; next: the card line`);
    const t = await ticket(host);
    expect(t.runNote).toBe("Built the tool; next: the card line");
    expect(typeof t.runNoteAt).toBe("string");
    const long = await run.call("set_note", { text: "a".repeat(121) });
    expect(long.isError).toBe(true);
    expect(long.text).toContain("keep it to 120 or fewer");
    expect((await ticket(host)).runNote).toBe("Built the tool; next: the card line");
    expect((await run.call("set_note", { text: "" })).text).toBe(`Cleared the note on the card of ${host}.`);
    expect((await ticket(host)).runNote).toBeNull();
    expect((await user.call("set_note", { text: "x" })).text).toBe("set_note works inside a board run or ticket chat, on its own ticket");
    // Over HTTP: only the ticket's own run writes it.
    const other = await newTicket("Someone else's card");
    const r = await d.api("POST", `${P}/tickets/${other}/note`, { text: "x" }, { "x-ckanban-run": `${SLUG}/${host}` });
    expect(r.status).toBe(403);
    expect((await d.api("POST", `${P}/tickets/${other}/note`, { text: "x" })).status).toBe(403);
  });

  test("own-ticket tools are refused outside a board run", async () => {
    expect((await user.call("follow_up", { note: "x", after: "1h" })).text).toBe("follow_up works inside a board run or ticket chat, on its own ticket");
    expect((await user.call("cancel_follow_up", { reason: "x" })).text).toBe("cancel_follow_up works inside a board run or ticket chat, on its own ticket");
    expect((await user.call("notify_user", { message: "x" })).text).toBe("notify_user works inside a board run or ticket chat, on its own ticket");
    const take = await user.call("take_devices", { names: ["contract-dev"] });
    expect(take).toMatchObject({ isError: true, text: "take_devices works inside a board run or ticket chat, for its own ticket" });
  });
});

describe("family group", () => {
  test("comment_ticket, chat_ticket, stop_ticket and delete_ticket", async () => {
    const id = await newTicket("Family member");
    expect((await user.call("comment_ticket", { id, text: "A note from MCP" })).text).toBe(`Commented on ${id}.`);
    const comments = await d.api("GET", `${P}/tickets/${id}/comments`);
    expect(comments.data.map((c: any) => c.text)).toContain("A note from MCP");

    const chat = await outside.call("chat_ticket", { id, message: "please start" });
    expect(chat.text).toStartWith(`Sent to ${id}. `);
    await until(async () => (await ticket(id)).status !== "backlog", 15_000, "the chat to start a run");
    // No board run or quick chat: a Claude session outside the board, marked beside the message.
    const marks = (await ticket(id)).outsideIn;
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ at: expect.any(String), text: "please start", host: "Claude" });

    const stop = await user.call("stop_ticket", { id });
    expect([`Stopped the run on ${id}.`, `${id} had no run to stop.`]).toContain(stop.text);

    const gone = await newTicket("To delete");
    expect((await user.call("delete_ticket", { id: gone })).text).toBe(`Deleted ${gone}.`);
    expect((await d.api("GET", `${P}/tickets/${gone}`)).status).toBe(404);
  });

  test("only chat_ticket from outside the board leaves an outsideIn mark", async () => {
    const id = await newTicket("Outside marks");
    await d.api("POST", `${P}/tickets/${id}/chat`, { text: "typed by the user" });
    await d.api("POST", `${P}/tickets/${id}/chat`, { text: "a forged source" }, { "x-ckanban-source": "ui" });
    const quick = await startMcp(d, { env: { MCP_TOOL_TIMEOUT: "6000", CKANBAN_QUICK_CHAT: `${SLUG}/c_1` } });
    try {
      expect((await quick.call("chat_ticket", { id, message: "from a quick chat" })).text).toStartWith(`Sent to ${id}. `);
    } finally {
      await quick.close();
    }
    // An ask_ticket fork has only CKANBAN_OUTPUT_DIR (`user` here): a board identity too.
    expect((await user.call("chat_ticket", { id, message: "from a fork" })).text).toStartWith(`Sent to ${id}. `);
    expect((await ticket(id)).outsideIn).toBeUndefined();
    await outside.call("chat_ticket", { id, message: "from outside" });
    expect((await ticket(id)).outsideIn.map((m: any) => m.text)).toEqual(["from outside"]);
  });

  test("delete_ticket keeps the ticket's waiting jobs and says so; cancelJobs cancels them; propose_delete lists them", async () => {
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const jobOf = async (src: string, name: string) =>
      (await d.api("POST", `${P}/jobs`, { name, at, action: { kind: "command", command: "echo hi" } }, { "x-ckanban-run": `${SLUG}/${src}` })).data;
    const keep = await newTicket("Keeps its job");
    const kept = await jobOf(keep, "Kept job");
    const r = await user.call("delete_ticket", { id: keep });
    expect(r.text).toStartWith(`Deleted ${keep}. 1 waiting job it scheduled stays scheduled and runs at its time: 'Kept job' (${kept.id}, `);
    expect(r.text).toEndWith("To stop one, call cancel_job.");
    expect((await d.api("GET", `${P}/jobs/${kept.id}`)).data.state).toBe("scheduled");

    const drop = await newTicket("Drops its job");
    const dropped = await jobOf(drop, "Dropped job");
    const c = await user.call("delete_ticket", { id: drop, cancelJobs: true });
    expect(c.text).toStartWith(`Deleted ${drop}. Cancelled 1 waiting job as asked: 'Dropped job' (${dropped.id}, `);
    expect((await d.api("GET", `${P}/jobs/${dropped.id}`)).data).toMatchObject({ state: "cancelled", result: { message: 'cancelled because you chose to when deleting "Drops its job"' } });
    expect((await user.call("delete_ticket", { id: drop, cancelJobs: "yes" })).text).toStartWith("cancelJobs must be true");

    const card = await newTicket("Card target");
    const cj = await jobOf(card, "Card job");
    const p = await run.call("propose_delete", { ids: [card], reason: "r" });
    expect(p.text).toContain(`These tickets scheduled 1 waiting job: 'Card job' (${cj.id}, `);
    expect(p.text).toContain("They stay scheduled and run at their time after the delete, unless the user ticks them to cancel on the card; tell the user.");
  });

  test("report_bug falls back to a prefilled link when gh can't file it", async () => {
    const r = await user.call("report_bug", { title: "Contract bug", description: "It broke.", includeLogs: false });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("GitHub CLI (gh) is not logged in.");
    expect(r.text).toMatch(/https:\/\/github\.com\/\S+\/issues\/new\?title=Contract\+bug/);
  });

  test("run-only tools refuse elsewhere", async () => {
    expect((await user.call("ask_ticket", { id: host, question: "q" })).text).toBe("ask_ticket works inside a board run (the answer comes back to that run's ticket)");
    expect((await user.call("merge_into_main")).text).toBe("merge_into_main works inside a tool ticket's board run");
    expect((await user.call("land_milestone", { summary: "s" })).text).toBe("land_milestone works inside the main ticket's board run");
    expect((await user.call("send_file", { path: "/etc/hosts" })).text).toBe("send_file works in a ticket's run and a ticket's chat, where the user reads what you send. This session is none of those: tell the user where the file is instead (/etc/hosts).");
    // A main ticket's run has no main ticket to merge into.
    expect((await run.call("merge_into_main")).text).toBe("only a tool ticket merges into its main ticket's copy");
  });

  test("a run that isn't working can't change other tickets", async () => {
    const other = await newTicket("Not yours");
    // The daemon decides: `host` has no run now, so naming it proves nothing (a working one may: ai-rights.test.ts).
    for (const [tool, args] of [["delete_ticket", { id: other }], ["create_ticket", { title: "From a run" }], ["comment_ticket", { id: other, text: "x" }]] as const) {
      const r = await run.call(tool, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain(notLive(host));
    }
    expect((await ticket(other)).title).toBe("Not yours");
    expect((await d.api("GET", `${P}/tickets/${other}/comments`)).data).toEqual([]);
    // Reading still works.
    expect((await run.call("get_ticket", { id: other })).text).toStartWith("Not yours");
  });
});

describe("forms group", () => {
  test("card tools validate and answer with the card text", async () => {
    const SHOWN = "Shown to the user as a card. It shows under your reply. End your turn and wait for their reply.";
    expect((await user.call("propose_ticket", { title: "Better title", description: "Better words" })).text).toBe(SHOWN);
    expect((await user.call("propose_ticket", { title: "", description: "x" })).text).toBe("title is required. Fix it and call propose_ticket again.");
    expect((await user.call("propose_branch", {})).text).toBe(SHOWN);
    const other = await newTicket("Maybe delete");
    expect((await user.call("propose_delete", { ids: [other], reason: "duplicate" })).text).toBe(SHOWN);
    expect((await user.call("propose_delete", { ids: ["t_20200101_none"], reason: "x" })).text).toBe(`no such ticket on board ${SLUG}: t_20200101_none. Check list_tickets.`);
    expect((await run.call("propose_delete", { ids: [host], reason: "x" })).text).toBe(SHOWN);
    expect((await d.api("GET", P + "/tickets/" + host)).status).toBe(200);
    // Nothing was deleted.
    expect((await d.api("GET", `${P}/tickets/${other}`)).status).toBe(200);
    expect((await user.call("propose_teammate", { name: "checker", prompt: "Check it.", why: "needed" })).text).toBe(SHOWN);

    const q = { questions: [{ question: "A or B?", options: [{ label: "A", recommended: true }, { label: "B" }] }] };
    expect((await run.call("ask_questions", q)).text).toBe("Shown to the user as a form. It shows under your reply. End your turn and wait for their reply.");
    expect((await run.call("ask_questions", { questions: [] })).text).toBe("questions must be a non-empty list. Fix it and call ask_questions again.");
    const keys = await user.call("ask_keys", { keys: [{ name: "SENTRY_TOKEN" }], reason: "r" });
    expect(keys.text).toStartWith("ask_keys works only in a board ticket's chat");
  });

  test("with the Chat page off, a teammate's own chat is told that no form or card was shown, and to ask in words", async () => {
    const home = await startMcp(d, { env: { MCP_TOOL_TIMEOUT: "6000", CKANBAN_QUICK_CHAT: `${SLUG}/home${defaultId}` } });
    try {
      const NOT_SHOWN = "Not shown: this chat has no forms or cards. Ask in your reply, one question at a time, with the choices as suggested answers.";
      const png = join(d.home, "unshown photo.png");
      writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]));
      expect((await d.api("PATCH", "/api/chat-page", { on: false })).status).toBe(200);
      const files = () => existsSync(join(d.home, "attachments")) ? readdirSync(join(d.home, "attachments")).length : 0;
      const before = files();
      const q = { questions: [{ question: "A or B?", options: [{ label: "A", recommended: true }, { label: "B" }], images: [png] }] };
      const calls: [string, Record<string, unknown>][] = [
        ["ask_questions", q],
        ["propose_ticket", { title: "Better title", description: "Better words" }],
        ["propose_branch", {}],
        ["propose_delete", { ids: [host], reason: "duplicate" }],
        ["propose_teammate", { name: "checker", prompt: "Check it.", why: "needed" }],
        ["propose_squad", { name: "pair", roster: [{ preset: "reviewer" }], why: "w" }],
        ["propose_huddle", { template: "auto-review" }],
        ["propose_automation", { name: "Inbox", summary: "Checks the inbox", script: "echo" }],
        ["propose_snippet", { name: "steps", text: "Do it" }],
      ];
      for (const [name, args] of calls) expect([name, (await home.call(name, args)).text]).toEqual([name, NOT_SHOWN]);
      expect(files()).toBe(before);
      // What does the work stays open to it.
      const made = await home.call("create_ticket", { title: "Made from the chat", description: "Words." });
      expect(made.isError, made.text).toBe(false);
    } finally {
      await home.close();
    }
  });

  test("on the Chat page a box counts as shown only when the board kept it with a reply", async () => {
    const start = (env: Record<string, string>) => startMcp(d, { env: { MCP_TOOL_TIMEOUT: "6000", ...env } });
    const home = await start({ CKANBAN_QUICK_CHAT: `${SLUG}/home${defaultId}` });
    const quick = await start({ CKANBAN_QUICK_CHAT: `${SLUG}/abc123` });
    const page = async (on: boolean) => expect((await d.api("PATCH", "/api/chat-page", on ? { on, home: SLUG } : { on })).status).toBe(200);
    const key = { keys: [{ envName: "ROSE_TRANSLATE_KEY", label: "Rose Translate key" }], reason: "to translate the page" };
    const signIn = { service: "rose-notes", reason: "to read the notes" };
    const boxes = async (m: Mcp) => {
      const k = await m.call("ask_keys", key), c = await m.call("ask_connection", signIn);
      expect([k.isError, k.text.slice(0, 32), c.isError, c.text.slice(0, 50)]).toEqual([false, "Shown to the user as a key box. ", false, "Shown to the user as a connect box for rose-notes."]);
    };
    try {
      await until(async () => (await d.api("GET", "/api/mcp")).data.servers.length, 15_000, "Claude's tools to be listed");
      // Off: Team shows the boxes, as before.
      await page(false);
      await boxes(home);
      await page(true);
      // This process belongs to no reply that works there (chatpage-cards.test.ts has the ones that do).
      for (const [name, args] of [["ask_keys", key], ["ask_connection", signIn]] as const) {
        const r = await home.call(name, args);
        expect([name, r.isError]).toEqual([name, true]);
        expect(r.text).not.toContain("Shown to the user");
      }
      // What is wrong with the call is still said first, and the way to Connections is right on a phone too.
      expect((await home.call("ask_keys", { keys: [], reason: "r" })).text).toEndWith("Fix it and call ask_keys again.");
      const none = { service: "Tulip Mail", reason: "r" };
      expect((await home.call("ask_connection", none)).text).toContain("Connections (Menu on a phone, the ⋯ at the bottom left on a computer)");
      // Every other chat keeps its boxes and words.
      await boxes(quick);
      await boxes(run);
      expect((await quick.call("ask_connection", none)).text).toContain("Connections (the ⋯ menu)");
    } finally {
      await page(false);
      await home.close();
      await quick.close();
    }
  });

  test("ask_questions copies a question's local photo into the attachments and checks board links", async () => {
    const png = join(d.home, "form photo.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    writeFileSync(png, bytes);
    const ask = (images: unknown) => run.call("ask_questions", { questions: [{ question: "This one?", options: [{ label: "A", recommended: true }, { label: "B" }], images }] });
    const r = await ask([png]);
    expect(r.isError).toBe(false);
    const [shown, line] = r.text.split("\n");
    expect(shown).toBe("Shown to the user as a form. It shows under your reply. End your turn and wait for their reply.");
    const name = line.match(/^Photo saved: (.+) -> \/api\/attachments\/([0-9a-f]{32}\.png)$/)!;
    expect(name[1]).toBe(png);
    expect((await d.api("GET", `/api/attachments/${name[2]}/info`)).data).toEqual({ size: bytes.length });
    // A board link to that copy needs no copy of its own.
    expect((await ask([`![x](http://127.0.0.1:1/api/attachments/${name[2]})`])).text).toBe(shown);
    // Prompts show board links as files in the attachments folder: that path, also inside a full URL, names the
    // stored photo itself and makes no new copy.
    const stored = join(d.home, "attachments", name[2]);
    const before = readdirSync(join(d.home, "attachments")).length;
    const url = `http://localhost:7777${stored}`;
    const again = await ask([stored, url]);
    expect(again.text).toBe(`${shown}\nPhoto saved: ${stored} -> /api/attachments/${name[2]}\nPhoto saved: ${url} -> /api/attachments/${name[2]}`);
    expect(readdirSync(join(d.home, "attachments")).length).toBe(before);
    const gone = join(d.home, "attachments", `${"1".repeat(32)}.png`);
    expect((await ask([`http://localhost:7777${gone}`])).text).toBe(`question 1, image 1: ${gone} doesn't exist (give the full path of an image file on this Mac). Fix it and call ask_questions again.`);
    const missing = `/api/attachments/${"0".repeat(32)}.png`;
    expect((await ask([png, missing])).text).toBe(`question 1, image 2: ${missing} is not on the board (no attachment named ${"0".repeat(32)}.png). Fix it and call ask_questions again.`);
    // With the board down, a link can't be checked: the answer says so instead of calling it missing.
    const down = await startMcp(d, { env: { CKANBAN_PORT: "1", MCP_TOOL_TIMEOUT: "6000" } });
    try {
      const q = { questions: [{ question: "This one?", options: [{ label: "A", recommended: true }, { label: "B" }], images: [missing] }] };
      expect((await down.call("ask_questions", q)).text).toBe(`question 1, image 1: ${missing} can't be checked: the board isn't answering. Fix it and call ask_questions again.`);
    } finally {
      await down.close();
    }
    const fake = join(d.home, "fake.jpg");
    writeFileSync(fake, "not a jpeg");
    expect((await ask([fake])).text).toBe(`question 1, image 1: ${fake} is not a valid JPG image (use a png, jpg, gif or webp). Fix it and call ask_questions again.`);
    expect((await ask(["/x/y.pdf"])).text).toBe("question 1, image 1: /x/y.pdf is not an image (use a png, jpg, gif or webp). Fix it and call ask_questions again.");
  });

  test("backup_file copies a file into the board's private folder", async () => {
    const r = await user.call("backup_file", { path: "README.md" });
    expect(r.isError).toBe(false);
    expect(r.text).toStartWith("Saved a private copy of ");
    const file = r.text.match(/ to (\S+) \(/)![1];
    expect(file.startsWith(join(d.home, "profiles", SLUG, ".key-backups") + "/")).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("# Contract test project\n");
    const missing = await user.call("backup_file", { path: "no-such-file.txt" });
    expect(missing.text).toContain("no-such-file.txt doesn't exist: nothing to back up.");
  });
});

describe("connections group", () => {
  test("list_connections, connection_tools, test_automation_script, propose_automation", async () => {
    const list = await user.call("list_connections");
    expect(list.text).toStartWith("Connections on this board (one list for every AI and the automations):\n(none yet)");
    const tools = await user.call("connection_tools", { name: "gmail" });
    expect(tools).toMatchObject({ isError: true });
    expect(tools.text).toStartWith('"gmail" isn\'t connected yet');

    const trial = await user.call("test_automation_script", { script: `echo '{"id":"a1","title":"First item"}'` });
    expect(trial.isError).toBe(false);
    expect(trial.text).toStartWith("Found 1 item in ");
    expect(trial.text).toContain("- [a1] First item");

    const card = await user.call("propose_automation", { name: "Inbox", summary: "Checks the inbox", script: "echo" });
    expect(card.text).toBe("Shown to the user as a card. It shows under your reply. End your turn and wait for their reply.");
  });
});

describe("huddles group", () => {
  test("presets: list, save, delete; not from a run that ended", async () => {
    const list = await user.call("list_huddle_presets");
    expect(list.text).toStartWith(`Teammates (huddle presets) on board ${SLUG}:`);
    expect(list.text).toContain('"roleId":"reviewer"');
    expect(list.text).not.toContain("Coordinate the huddle");
    expect(list.text.split("\n\nGallery")[0]).not.toContain("- reviewer:");

    const saved = await user.call("save_huddle_preset", { name: "contract-role", prompt: "Check the contract." });
    expect(saved.text).toStartWith(`Saved preset "contract-role" on board ${SLUG}:`);
    const presets = (await d.api("GET", `${P}/huddle-presets`)).data;
    expect(JSON.stringify(presets)).toContain("Check the contract.");

    const inRun = await run.call("save_huddle_preset", { name: "run-role", prompt: "x" });
    expect(inRun.isError).toBe(true);
    expect(JSON.stringify((await d.api("GET", `${P}/huddle-presets`)).data)).not.toContain("run-role");

    expect((await user.call("delete_huddle_preset", { name: "contract-role" })).text).toBe('Deleted preset "contract-role".');
    expect(JSON.stringify((await d.api("GET", `${P}/huddle-presets`)).data)).not.toContain("Check the contract.");
  });

  test("teammates take an AI, model and effort; a wrong one is refused; the list shows them and the gallery", async () => {
    // The fake Codex lists gpt-fake-1 (default; low, medium, high as the board offers them) and gpt-fake-mini (low only).
    const wrongModel = await user.call("save_huddle_preset", { name: "codex-helper", prompt: "Check on Codex.", provider: "codex", model: "opus" });
    expect(wrongModel.isError).toBe(true);
    expect(wrongModel.text).toContain('Codex has no model "opus". Pick one of: gpt-fake-1, gpt-fake-mini');
    const wrongEffort = await user.call("save_huddle_preset", { name: "codex-helper", prompt: "Check on Codex.", provider: "codex", model: "gpt-fake-mini", effort: "high" });
    expect(wrongEffort.isError).toBe(true);
    expect(wrongEffort.text).toContain("Codex's gpt-fake-mini offers the efforts low; \"high\" isn't one of them.");
    expect(JSON.stringify((await d.api("GET", `${P}/huddle-presets`)).data)).not.toContain("codex-helper");

    const saved = await user.call("save_huddle_preset", { name: "codex-helper", prompt: "Check on Codex.", provider: "codex", model: "gpt-fake-1", effort: "high" });
    expect(saved.isError).toBe(false);
    expect(saved.text).toContain("- codex-helper: Check on Codex. (tagged, reads only, Codex, model gpt-fake-1, effort high; this board only)");
    expect((await d.api("GET", `${P}/huddle-presets`)).data.find((p: any) => p.name === "codex-helper")).toMatchObject({ provider: "codex", model: "gpt-fake-1", effort: "high", providerPicked: true });

    const list = (await user.call("list_huddle_presets")).text;
    expect(list).not.toContain("Check on Codex.");
    expect(list).toContain('"roleId":"qa-lead"');
    expect(list).toContain("- Codex (codex): can run. Models: gpt-fake-1 (default) [low, medium, high]; gpt-fake-mini [low]");

    // A run proposes one instead; a model its AI doesn't have is refused there too, before any card shows.
    const bad = await run.call("propose_teammate", { name: "codex-two", prompt: "x", provider: "codex", model: "sonnet", why: "No one checks on Codex." });
    expect(bad.isError).toBe(true);
    expect(bad.text).toStartWith('Codex has no model "sonnet". Pick one of: gpt-fake-1, gpt-fake-mini; or leave it empty for its default. Fix it and call propose_teammate again.');
    const good = await run.call("propose_teammate", { name: "codex-two", prompt: "x", provider: "codex", model: "gpt-fake-mini", effort: "low", why: "No one checks on Codex." });
    expect(good.isError).toBe(false);
    // An old caller that still sends a model per seat is ignored, not refused.
    const card = await run.call("propose_squad", { name: "old-style", roster: [{ preset: "reviewer", model: "sonnet" }], why: "Kept from an old huddle." });
    expect(card.isError).toBe(false);

    expect((await user.call("delete_huddle_preset", { name: "codex-helper" })).text).toBe('Deleted preset "codex-helper".');
  });

  test("read, post, findings and brief in a huddle the user started", async () => {
    const id = fixtureBot(d,"helper",{provider:"claude"});
    const t = await newTicket("Huddle host");
    const h = await d.api("POST", `${P}/huddles`, { ticketId: t, roster: [{ botId:id,roleId:"reviewer",handle:"reviewer" }] });
    expect(h.status).toBe(201);
    const huddle = h.data.id;

    const read = await user.call("huddle_read", { huddle });
    expect(read.text).toStartWith(`Huddle ${huddle} on ticket ${t} "Huddle host": live. You are @you.`);
    expect((await user.call("huddle_post", { huddle, text: "hello team" })).text).toMatch(/^Posted #\d+ as @you\.$/);
    expect((await user.call("huddle_findings", { huddle, action: "add", text: "a finding" })).text).toBe("- f1 [open] a finding (by @you)");
    expect((await user.call("huddle_brief", { huddle, text: "the brief" })).text).toBe("Pinned brief updated (9 characters).");

    const listed = (await user.call("list_huddles")).text;
    expect(listed).toContain(`${huddle}  [live]  `);
    expect(listed).toContain(`; on ${t}; started `);
    expect(listed).toContain("@reviewer; 1 open findings");
    expect((await user.call("list_huddles", { ticket: host })).text).toBe(`No huddles on ${host}.`);
    expect((await user.call("list_huddles", { ticket: t, limit: 1 })).text.split("\n")).toHaveLength(1);

    const view = await d.api("GET", `${P}/huddles/${huddle}?limit=60`);
    expect(view.status).toBe(200);
    expect(view.data.huddle.brief.text).toBe("the brief");
    expect(view.data.huddle.findings).toMatchObject([{ id: "f1", text: "a finding", status: "open", by: "you" }]);
    expect(view.data.messages.map((m: any) => m.text)).toContain("hello team");

    expect((await user.call("huddle_status", { huddle, status: "done" })).text).toBe("the user has no huddle status");
    expect((await user.call("huddle_mode", { huddle, mode: "tagged" })).text).toBe("outside a board run you are the user; change a participant's mode on the board");
    expect((await user.call("huddle_hand_in", { huddle, summary: "x" })).text).toBe("only teammates hand in changes; yours are in the ticket's folder already");
    expect((await user.call("huddle_review_changes", { huddle, id: "reviewer", accept: true })).text).toBe(`no hand-in reviewer in huddle ${huddle}`);

    const added = await user.call("huddle_add_participant", { huddle, botId:id, roleId:"reviewer",handle:"reviewer", focus: "a second look" });
    expect(added.text).toBe("Added @reviewer-1 (reviewer, tagged); they start now. 3/8 participants.");
    expect((await user.call("huddle_allow_changes", { huddle, handle: "reviewer-1" })).text).toBe("@reviewer-1 can change files now; it was tagged and works in its own copy of the folder from its next turn.");
    const people = (await d.api("GET", `${P}/huddles/${huddle}?limit=1`)).data.huddle.participants;
    expect(people.find((p: any) => p.handle === "reviewer-1")).toMatchObject({ mode: "tagged", canEdit: true });

    // Closing needs the summary file first (its path is in the answer).
    const early = await user.call("huddle_close", { huddle, reason: "done" });
    expect(early.isError).toBe(true);
    const summary = early.text.match(/^write the huddle summary first: (\S+summary\.md) /)![1];
    expect(summary).toBe(join(d.home, "profiles", SLUG, "tickets", t, "outputs", "huddles", huddle, "summary.md"));
    mkdirSync(dirname(summary), { recursive: true });
    writeFileSync(summary, "# Summary\n\nAll checked.\n");
    const closed = await user.call("huddle_close", { huddle, reason: "done" });
    expect(closed.text).toBe("Asked to close the huddle. It closes by itself in a few minutes once nothing waits for the user (a hand-in, an open finding, a learning to review, an unread message for them), unless the user keeps it open; they can also close it now.");
    expect((await d.api("GET", `${P}/huddles/${huddle}?limit=1`)).data.huddle.status).toBe("live");
  });

  test("huddle tools need a huddle; start_huddle and propose_huddle", async () => {
    expect((await user.call("huddle_read")).text).toBe("huddle is required outside a board run");
    expect((await run.call("huddle_read")).text).toBe(`ticket ${host} is in no open huddle`);
    const start = await user.call("start_huddle", { trigger: "security", reason: "r" });
    expect(start).toMatchObject({ isError: true, text: "ticket is required outside a ticket's run or chat: the ticket the huddle works on" });
    for (const trigger of ["asked", "important", "security", "data", "payments"]) {
      expect((await run.call("start_huddle", { trigger, reason: "r" })).text).toStartWith("trigger can only be user (or left out)");
    }
    expect((await user.call("propose_huddle", { template: "auto-review" })).text).toBe("Shown to the user as a card. It shows under your reply. End your turn and wait for their reply.");
    expect((await user.call("propose_squad", { name: "pair", roster: [{ preset: "reviewer" }], why: "w" })).text).toBe("Shown to the user as a card. It shows under your reply. End your turn and wait for their reply.");
  });
});

describe("artifacts group", () => {
  test("read_artifact needs a url; publish_artifact saves the page before the helper runs", async () => {
    expect((await user.call("read_artifact", { url: "" })).text).toBe("url is required");
    // The fake Claude can't publish, so the helper fails; the page is already saved under CKANBAN_OUTPUT_DIR.
    const r = await user.call("publish_artifact", { html: "<html><body>hi</body></html>", title: "Contract Page" });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("artifact publish failed: ");
    expect(readFileSync(join(outDir, "artifacts", "contract-page.html"), "utf8")).toBe("<html><body>hi</body></html>");
  }, 30_000);
});

describe("helper group", () => {
  test("propose_helper_rule shows a card only in a board run", async () => {
    const out = await user.call("propose_helper_rule", { text: "Website enquiries can wait until morning" });
    expect(out.isError).toBe(true);
    expect(out.text).toStartWith("Nothing was saved and no card was shown: only a board ticket's chat can show the user a card for this");
    const inRun = await run.call("propose_helper_rule", { text: "Website enquiries can wait until morning" });
    expect(inRun.isError).toBe(false);
    expect(inRun.text).toStartWith("Nothing is saved yet: the board shows the user a card");
  });
});

describe("schedules group", () => {
  test("create, update, history, run now and delete a schedule", async () => {
    const created = await user.call("create_schedule", { name: "Nightly", title: "Nightly {date}", body: "Check.", cron: "0 3 * * *" });
    expect(created.isError).toBe(false);
    const id = created.text.match(/^Created schedule (\w+) on board mcp: Nightly, Every day at 03:00 \(0 3 \* \* \*\), auto mode\./)![1];
    expect(created.text).toContain("Next runs: ");
    const listed = (await d.api("GET", `${P}/schedules`)).data.find((s: any) => s.id === id);
    expect(listed).toMatchObject({ name: "Nightly", title: "Nightly {date}", body: "Check.", cron: "0 3 * * *", enabled: true });
    expect((await user.call("list_schedules")).text).toContain(id);

    expect((await user.call("update_schedule", { id, enabled: false })).text).toBe(`Updated: ${id}  [paused]  Nightly: Every day at 03:00 (0 3 * * *); runs as @pip`);
    expect((await d.api("GET", `${P}/schedules`)).data.find((s: any) => s.id === id).enabled).toBe(false);

    const hist = await user.call("schedule_history", { id });
    expect(hist.text).toContain("paused enabled by the user");
    expect(hist.text).toContain("created by the user");

    const ran = await user.call("run_schedule", { id });
    const made = ran.text.match(/created ticket (t_\d{8}_\w+)/)![1];
    expect((await ticket(made)).title).toStartWith("Nightly ");

    // From a ticket that isn't working now nothing is deleted.
    const asked = await run.call("delete_schedule", { id, reason: "not needed" });
    expect(asked).toMatchObject({ isError: true, text: notLive(host) });
    expect((await d.api("GET", `${P}/schedules`)).data.some((s: any) => s.id === id)).toBe(true);
    expect((await run.call("delete_schedule", { id: "nope" })).text).toBe(`no schedule nope on board ${SLUG}. Check list_schedules.`);

    const del = await user.call("delete_schedule", { id });
    expect(del.text).toBe(`Deleted schedule ${id} "Nightly" (Every day at 03:00). The tickets it created stay.`);
    expect((await d.api("GET", `${P}/schedules`)).data.some((s: any) => s.id === id)).toBe(false);
  });

  test("one-time jobs: schedule, list, update, run now, cancel", async () => {
    const made = await user.call("schedule_job", { name: "Later", at: "2030-01-01 09:00", action: { kind: "command", command: "echo hi" } });
    const id = made.text.match(/^Scheduled job (\w+) on board mcp: Later runs /)![1];
    expect((await d.api("GET", `${P}/jobs/${id}`)).data).toMatchObject({ id, name: "Later", state: "scheduled", action: { kind: "command", command: "echo hi" } });
    expect((await user.call("list_jobs")).text).toContain(`${id}  [scheduled]  Later: `);

    expect((await user.call("update_job", { id, name: "Later on" })).text).toStartWith(`Updated: ${id}  [scheduled]  Later on: `);
    expect((await d.api("GET", `${P}/jobs/${id}`)).data.name).toBe("Later on");

    expect((await user.call("run_job_now", { id })).text).toStartWith(`Started: ${id}  [`);
    await until(async () => (await d.api("GET", `${P}/jobs/${id}`)).data.state !== "scheduled", 15_000, "the job to run");

    const other = (await user.call("schedule_job", { name: "Never", at: "2030-01-02 09:00", action: { kind: "command", command: "echo no" } })).text.match(/job (\w+)/)![1];
    expect((await user.call("cancel_job", { id: other })).text).toStartWith(`Cancelled: ${other}  [cancelled]  Never: `);
    expect((await d.api("GET", `${P}/jobs/${other}`)).data.state).toBe("cancelled");
  });
});
