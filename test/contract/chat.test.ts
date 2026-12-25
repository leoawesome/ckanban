// Outside-in contract: a ticket's chat beyond one message. Questions forms (the ask_questions tool and the older
// <ckanban-questions> block) and their answers, Skip (closing a form unanswered), proposals (propose_ticket) and Apply, follow-up work,
// mockup blocks saved to outputs, a message sent while a run works (it steers the run), the streamed reply (`draft`
// events), slash commands and the Planning chat. The fake Claude's FAKE_PLAN_FILE makes a turn call tools or add text
// when its message contains a marker. See contracts/api.md ("Ticket chat, runs and conversation", "Ticket cards").
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { startedFeature } from "./runs";
import { parseTicketFile, readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const SLUG = "chat";
const planDir = mkdtempSync(join(tmpdir(), "ck-contract-plan-"));
const PLAN_FILE = join(planDir, "plan.json");
const ARGS = () => join(d.home, "..", "claude-args.jsonl");

const QUESTIONS = [
  { question: "Which colour?", context: "The header uses it.", options: [{ label: "Red", recommended: true }, { label: "Blue", description: "calmer", mockup: "b-blue.html" }], multiSelect: false },
  { question: "Which pages?", options: [{ label: "Board" }, { label: "Chat" }], multiSelect: true },
];
const MOCKUP = '<ckanban-mockup name="b-blue.html"><html><body style="background:blue">Blue</body></html></ckanban-mockup>';

writeFileSync(PLAN_FILE, JSON.stringify([
  { match: "ASK-TOOL", status: "questions", tools: [{ name: "mcp__ckanban__ask_questions", input: { questions: QUESTIONS, urgent: true, why: "The plan waits on it." } }] },
  { match: "ASK-MATE", status: "questions", tools: [{ name: "mcp__ckanban__ask_questions", input: { questions: [{ question: "Keep @codex second?", options: [{ label: "Looks good" }, { label: "Ask @gemini" }] }] } }] },
  { match: "ASK-BLOCK", status: "questions", text: `Two things first.\n<ckanban-questions>${JSON.stringify(QUESTIONS)}</ckanban-questions>` },
  { match: "BAD-BLOCK", text: "<ckanban-questions>[{not json</ckanban-questions>" },
  { match: "PROPOSE", tools: [{ name: "mcp__ckanban__propose_ticket", input: { title: "⭐ Blue header", description: "## Goal\nMake the header blue." } }] },
  // The real CLI's shape: the call has a uuid and gets its result, so the board writes the card into the ticket.
  { match: "WRITE-ONE", results: true, tools: [{ name: "mcp__ckanban__propose_ticket", input: { title: "Written title", description: "## Goal\nWritten by the card." } }] },
  { match: "WRITE-TWO", results: true, tools: [{ name: "mcp__ckanban__propose_ticket", input: { title: "Second title", description: "## Goal\nSecond card." } }] },
  { match: "WRITE-MOVE", results: true, tools: [{ name: "mcp__ckanban__propose_ticket", input: { title: "Moved title", description: "Moves it.", partOf: "none" } }] },
  { match: "MOCKUP", text: `Here is the idea.\n${MOCKUP}` },
]));

beforeAll(async () => {
  d = await startDaemon({
    // FAKE_STEP_MS: each run takes a few hundred ms (so a second message arrives while it works); FAKE_STREAM_DELAY:
    // its reply streams in two pieces with a pause (draft events).
    env: { FAKE_PLAN_FILE: PLAN_FILE, FAKE_STEP_MS: "150", FAKE_STREAM_DELAY: "300" },
    before: ({ project }) => {
      // A project command: offered in the / picker and sent to Claude as `/hello args`.
      mkdirSync(join(project, ".claude", "commands"), { recursive: true });
      writeFileSync(join(project, ".claude", "commands", "hello.md"), "---\ndescription: Say hello\n---\nSay hello to $ARGUMENTS\n");
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Chat", path: d.project })).status).toBe(201);
  // User-only actions go through the phone access listener (phone.ts), as the user's own browser.
  writeRemoteJson(d.home, true);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(planDir, { recursive: true, force: true });
}, 30_000);

const tp = (id: string, rest = "") => `/api/profiles/${SLUG}/tickets/${id}${rest}`;
const ticketDir = (id: string) => join(d.home, "profiles", SLUG, "tickets", id);
const newTicket = async (title: string, extra: Record<string, unknown> = {}) => (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title, body: "", ...extra })).data;
/** When each ticket was last sent a chat message (idle() waits for a run that ended after it). */
const sentAt = new Map<string, number>();
const chat = (id: string, text: string, headers?: Record<string, string>) => {
  sentAt.set(id, Date.now());
  return d.api("POST", tp(id, "/chat"), { text }, headers);
};
const idle = (id: string) => until(async () => {
  const t = (await d.api("GET", tp(id))).data;
  return !t.running && t.runEndedAt && Date.parse(t.runEndedAt) >= (sentAt.get(id) ?? 0) && !(t.queued ?? []).length ? t : null;
}, 20_000, `ticket ${id}'s run to end`);
const conversation = async (id: string) => (await d.api("GET", tp(id, "/conversation"))).data;
/** Waits until the conversation has an entry matching `pick`. */
const entry = (id: string, pick: (e: any) => boolean, what: string) => until(async () => (await conversation(id)).entries.find(pick), 20_000, what);
const ticketFile = (id: string) => parseTicketFile(readFileSync(join(ticketDir(id), "ticket.md"), "utf8"));
/** The fake Claude's starts for one ticket's session. */
const runsOf = async (id: string) => {
  const sid = (await d.api("GET", tp(id))).data.sessionId;
  return runsStarted().filter((r) => r.args.includes(sid));
};
const runsStarted = () => (existsSync(ARGS()) ? readFileSync(ARGS(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

/** The event stream: collects every `data:` message until stopped. */
async function listen() {
  const ctl = new AbortController();
  const res = await fetch(`${d.url}/api/events`, { signal: ctl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const events: any[] = [];
  let buf = "";
  let connected = false;
  (async () => {
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) return;
        buf += dec.decode(r.value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.startsWith(": connected")) connected = true;
          if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
        }
      }
    } catch {}
  })();
  await until(() => connected, 5_000, "the event stream to connect");
  return { events, stop: () => ctl.abort() };
}

describe("questions forms", () => {
  test("ask_questions shows as a form with its urgency; the answer is a chat message that starts a new run", async () => {
    const t = await newTicket("Pick a colour");
    expect((await chat(t.id, "Plan it ASK-TOOL")).status).toBe(202);
    const form = await entry(t.id, (e) => e.questions, "the questions form");
    expect(form).toMatchObject({ role: "assistant", kind: "text", ask: { urgent: true, why: "The plan waits on it." } });
    expect(form.uuid).toContain("tu_plan_");
    expect(form.questions).toEqual([
      { question: "Which colour?", context: "The header uses it.", multiSelect: false, options: [{ label: "Red", recommended: true }, { label: "Blue", description: "calmer", recommended: false, mockup: "b-blue.html" }] },
      { question: "Which pages?", multiSelect: true, options: [{ label: "Board", recommended: false }, { label: "Chat", recommended: false }] },
    ]);
    // The ticket now waits on the user: its card says so and its session summary holds the open form.
    const asked = await idle(t.id);
    expect(asked.attention).toMatchObject({ kind: "questions", label: "Answer 2 questions" });
    expect(asked.session).toMatchObject({ openQuestions: 2, openFormId: form.uuid });
    expect(asked.session.openForm).toEqual(form.questions);

    // The web form sends its answers as one message starting "My answers:"; the same answer twice is sent once.
    const answer = "My answers:\n- Which colour? → Red\n- Which pages? → Board, Chat";
    expect((await chat(t.id, answer)).status).toBe(202);
    expect((await chat(t.id, answer)).status).toBe(202);
    const answered = await idle(t.id);
    await Bun.sleep(300);
    const runs = await runsOf(t.id);
    expect(runs.length).toBe(2);
    expect(runs[1].args).toContain("--resume");
    expect(runs[1].prompt).toContain(answer);
    expect(answered.attention?.kind).not.toBe("questions");
    await entry(t.id, (e) => e.role === "user" && e.text === answer, "the answer in the conversation");
  }, 45_000);

  test("answers that name a teammate go to the one at the desk, never to a visitor", async () => {
    const t = await newTicket("Who comes second");
    await chat(t.id, "ASK-MATE please");
    await entry(t.id, (e) => e.questions, "the questions form");
    await idle(t.id);
    const answer = "My answers:\n- Keep @codex second? → Ask @gemini";
    const r = await chat(t.id, answer);
    expect(r.status).toBe(202);
    expect(r.data.guestTurn).toBeUndefined();
    const after = await idle(t.id);
    expect((await runsOf(t.id)).at(-1).prompt).toContain(answer);
    expect(after.guestTurns ?? []).toEqual([]);
    expect(after.attention?.kind).not.toBe("questions");
  }, 45_000);

  test("Skip marks the form closed on the ticket; unknown or repeated closes are refused", async () => {
    const t = await newTicket("Close me");
    await chat(t.id, "ASK-TOOL please");
    const form = await entry(t.id, (e) => e.questions, "the questions form");
    await idle(t.id);
    // User only: a run's header is refused.
    expect((await d.api("PUT", tp(t.id, `/closed-forms/${form.uuid}`), {}, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    // A program without the board's Origin is refused too; the user's browser (here: the owner's phone) closes it.
    expect((await d.api("PUT", tp(t.id, `/closed-forms/${form.uuid}`), {})).status).toBe(403);
    const closed = await phone(d, "PUT", tp(t.id, `/closed-forms/${form.uuid}`), {});
    expect(closed.status).toBe(200);
    expect(closed.data.closedForms[form.uuid]).toEqual({ at: expect.any(String), by: "user", run: expect.any(String), sessionId: expect.any(String) });
    expect(ticketFile(t.id).meta.closedForms).toHaveProperty(form.uuid);
    expect(closed.data.attention?.kind).not.toBe("questions");
    // Closing it again changes nothing and answers 200.
    expect((await phone(d, "PUT", tp(t.id, `/closed-forms/${form.uuid}`), {})).status).toBe(200);
    // An id that is no form of this chat answers 409 (the 404 in api.md is only for a ticket without a chat).
    expect((await phone(d, "PUT", tp(t.id, "/closed-forms/no-such-form"), {})).status).toBe(409);
    // A run the board starts by itself (a follow-up's wake) ends later: the form stays skipped.
    expect((await d.api("POST", tp(t.id, "/follow-up"), { after: "2h", note: "Check the reply" })).status).toBe(201);
    sentAt.set(t.id, Date.now());
    expect((await d.api("POST", tp(t.id, "/follow-up/now"), {})).status).toBe(202);
    const woken = await idle(t.id);
    expect(woken.runEndedAt).not.toBe(closed.data.runEndedAt);
    // Still unanswered in the conversation, so only the skip keeps it from asking again.
    expect(woken.session.openQuestions).toBe(2);
    expect(woken.attention?.kind).not.toBe("questions");
  }, 45_000);

  test("Skip tells Claude once", async () => {
    const t = await newTicket("Close me too");
    await chat(t.id, "ASK-TOOL please");
    const form = await entry(t.id, (e) => e.questions, "the questions form");
    await idle(t.id);
    expect((await phone(d, "PUT", tp(t.id, `/closed-forms/${form.uuid}`), {})).status).toBe(200);
    // Skip tells Claude: the next message's prompt says the form was skipped, once (the run after it moves on).
    await chat(t.id, "carry on");
    await idle(t.id);
    expect((await runsOf(t.id)).at(-1).prompt).toContain("pressed Skip on your last questions form");
    await chat(t.id, "and again");
    await idle(t.id);
    expect((await runsOf(t.id)).at(-1).prompt).not.toContain("pressed Skip");
  }, 30_000);

  test("Answer after all: the user takes their own Skip back while nothing has moved on, and nobody else can", async () => {
    const t = await newTicket("Reopen me");
    await chat(t.id, "ASK-TOOL please");
    const form = await entry(t.id, (e) => e.questions, "the questions form");
    const asked = await idle(t.id);
    const at = tp(t.id, `/closed-forms/${form.uuid}`);
    // Nothing is skipped yet.
    expect((await phone(d, "DELETE", at)).status).toBe(409);
    const closed = await phone(d, "PUT", at, {});
    expect(closed.data.attention?.kind).not.toBe("questions");
    // The user only: not the ticket's own run by name, nor a program without the board's Origin.
    expect((await d.api("DELETE", at, undefined, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    expect((await d.api("DELETE", at)).status).toBe(403);
    expect((await phone(d, "DELETE", tp(t.id, "/closed-forms/no-such-form"))).status).toBe(409);
    expect((await phone(d, "DELETE", tp("t_20260101_none", `/closed-forms/${form.uuid}`))).status).toBe(404);
    expect(ticketFile(t.id).meta.closedForms).toHaveProperty(form.uuid);

    const stream = await listen();
    const back = await phone(d, "DELETE", at);
    expect(back.status).toBe(200);
    // Said as null, never left out: an open page lays the update over the ticket it has.
    expect(back.data.closedForms).toBeNull();
    const told = await until(() => stream.events.findLast((e) => e.type === "ticket.updated" && e.ticket.id === t.id), 5_000, "the page to hear of it");
    expect(told.ticket.closedForms).toBeNull();
    stream.stop();
    expect(back.data.attention).toMatchObject({ kind: "questions", label: "Answer 2 questions" });
    // Only the mark went: nothing ran and the rest of the ticket is as it was before Skip.
    const { closedForms: _c, updatedAt: _u, ...was } = asked;
    const { closedForms: _d, updatedAt: _v, ...now } = back.data;
    expect(now).toEqual(was);

    // The answers reach the AI without a word about a Skip.
    const answer = "My answers:\n- Which colour? → Red\n- Which pages? → Board";
    await chat(t.id, answer);
    await idle(t.id);
    const { prompt } = (await runsOf(t.id)).at(-1);
    expect(prompt).toContain(answer);
    expect(prompt).not.toContain("pressed Skip");
  }, 45_000);

  test("Answer after all is refused once something moved on, or when it wasn't the user who closed the form", async () => {
    const t = await newTicket("Too late");
    await chat(t.id, "ASK-TOOL please");
    const form = await entry(t.id, (e) => e.questions, "the questions form");
    await idle(t.id);
    const at = tp(t.id, `/closed-forms/${form.uuid}`);
    expect((await phone(d, "PUT", at, {})).status).toBe(200);
    // A run the board starts by itself leaves the form the newest one, but it was told of the Skip.
    expect((await d.api("POST", tp(t.id, "/follow-up"), { after: "2h", note: "Check the reply" })).status).toBe(201);
    sentAt.set(t.id, Date.now());
    expect((await d.api("POST", tp(t.id, "/follow-up/now"), {})).status).toBe(202);
    await until(async () => (await d.api("GET", tp(t.id))).data.running, 10_000, "the wake to run");
    expect((await phone(d, "DELETE", at)).status).toBe(409);
    const woken = await idle(t.id);
    expect(woken.session.openFormId).toBe(form.uuid);
    expect((await phone(d, "DELETE", at)).status).toBe(409);
    expect(ticketFile(t.id).meta.closedForms).toHaveProperty(form.uuid);
  }, 45_000);

  test("the older <ckanban-questions> block becomes a form and leaves the text; a broken block stays visible", async () => {
    const t = await newTicket("Block form");
    await chat(t.id, "ASK-BLOCK now");
    const form = await entry(t.id, (e) => e.questions, "the block form");
    expect(form.questions.map((q: any) => q.question)).toEqual(["Which colour?", "Which pages?"]);
    expect(form.text).not.toContain("ckanban-questions");
    expect(form.text).toContain("Two things first.");
    await idle(t.id);

    const u = await newTicket("Broken block");
    await chat(u.id, "BAD-BLOCK");
    const bad = await entry(u.id, (e) => e.unreadable, "the unreadable block");
    expect(bad.unreadable).toBe("questions");
    expect(bad.text).toContain("<ckanban-questions>");
    expect(bad.questions).toBeUndefined();
    await idle(u.id);
  }, 45_000);
});

describe("proposals", () => {
  test("propose_ticket shows a proposal; Apply is a PATCH of the ticket's title, body and star", async () => {
    const t = await newTicket("Header colour");
    await chat(t.id, "PROPOSE something");
    const p = await entry(t.id, (e) => e.proposal, "the proposal");
    // A leading star is literal title text.
    expect(p.proposal).toEqual({ title: "⭐ Blue header", description: "## Goal\nMake the header blue." });
    await idle(t.id);

    // Apply (the web card): one PATCH; "Apply & start work" adds status ready.
    const applied = await d.api("PATCH", tp(t.id), { title: p.proposal.title, body: p.proposal.description });
    expect(applied.status).toBe(200);
    expect(applied.data).toMatchObject({ title: "⭐ Blue header", body: "## Goal\nMake the header blue." });
    const file = ticketFile(t.id);
    expect(file.meta).toMatchObject({ title: "⭐ Blue header" });
    expect(file.meta.important).toBeUndefined();
    expect(file.body.trim()).toBe("## Goal\nMake the header blue.");
  }, 30_000);

  describe("the card writes the ticket by itself (Backlog and Planning)", () => {
    const BEFORE = "\nMy own words.\n\n  - kept exactly  \n";
    /** A Planning ticket starts its refine run when made: wait for it before chatting. */
    const planning = async (title: string, body: string) => {
      const t = await newTicket(title, { body, status: "planning" });
      await idle(t.id);
      return t;
    };
    const written = async (id: string, match: string) => {
      await chat(id, match);
      await idle(id);
      return entry(id, (e) => e.proposal && e.uuid && JSON.stringify(e.proposal).includes(match === "WRITE-ONE" ? "Written" : match === "WRITE-TWO" ? "Second" : "Moved"), "the card");
    };

    test("in Planning it writes title and body at once; Undo puts the exact earlier text back, once", async () => {
      const t = await planning("Planned", BEFORE);
      const card = await written(t.id, "WRITE-ONE");
      const after = (await d.api("GET", tp(t.id))).data;
      expect(after).toMatchObject({ title: "Written title", body: "## Goal\nWritten by the card." });
      expect(after.cardWrite).toMatchObject({ uuid: card.uuid, before: { title: "Planned", important: false } });
      // Only the user undoes.
      expect((await d.api("PUT", tp(t.id, `/proposal-cards/${card.uuid}`), { action: "undo" }, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
      const undone = await phone(d, "PUT", tp(t.id, `/proposal-cards/${card.uuid}`), { action: "undo" });
      expect(undone.status).toBe(200);
      expect(ticketFile(t.id).meta.title).toBe("Planned");
      expect(readFileSync(join(ticketDir(t.id), "ticket.md"), "utf8").endsWith(`---\n${BEFORE}`)).toBe(true);
      expect((await phone(d, "PUT", tp(t.id, `/proposal-cards/${card.uuid}`), { action: "undo" })).status).toBe(409);
      // "Update ticket" writes it again, with its own Undo.
      const again = await phone(d, "PUT", tp(t.id, `/proposal-cards/${card.uuid}`), { action: "write", proposal: card.proposal });
      expect(again.data).toMatchObject({ title: "Written title", cardWrite: { uuid: card.uuid } });
      // Once the ticket moved on, the work may use this text: no Undo.
      expect((await d.api("PATCH", tp(t.id), { status: "review" })).status).toBe(200);
      expect((await phone(d, "PUT", tp(t.id, `/proposal-cards/${card.uuid}`), { action: "undo" })).status).toBe(409);
    }, 45_000);

    test("a description edited by hand since the last write is never overwritten", async () => {
      const t = await planning("Edited", "start");
      await written(t.id, "WRITE-ONE");
      expect((await d.api("PATCH", tp(t.id), { body: "Written, then my own edit." })).status).toBe(200);
      const card = await written(t.id, "WRITE-TWO");
      const now = (await d.api("GET", tp(t.id))).data;
      expect(now).toMatchObject({ title: "Written title", body: "Written, then my own edit." });
      expect(now.cardWrite.skipped).toEqual({ uuid: card.uuid, why: "edited" });
      // Undo of the first card would lose the edit.
      expect((await phone(d, "PUT", tp(t.id, `/proposal-cards/${now.cardWrite.uuid}`), { action: "undo" })).status).toBe(409);
    }, 45_000);

    test("the text from before the first card stays restorable after two cards", async () => {
      const t = await planning("Mine", BEFORE);
      await written(t.id, "WRITE-ONE");
      const two = await written(t.id, "WRITE-TWO");
      const now = (await d.api("GET", tp(t.id))).data;
      expect(now).toMatchObject({ title: "Second title", cardWrite: { uuid: two.uuid, before: { title: "Written title" }, original: { title: "Mine", body: BEFORE } } });
      // Only the user restores, only from the newest written card.
      expect((await d.api("PUT", tp(t.id, `/proposal-cards/${two.uuid}`), { action: "restore" }, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
      const restored = await phone(d, "PUT", tp(t.id, `/proposal-cards/${two.uuid}`), { action: "restore" });
      expect(restored.status).toBe(200);
      expect(ticketFile(t.id).meta.title).toBe("Mine");
      expect(readFileSync(join(ticketDir(t.id), "ticket.md"), "utf8").endsWith(`---\n${BEFORE}`)).toBe(true);
      expect(restored.data.cardWrite).toMatchObject({ undone: two.uuid, restored: true, original: { body: BEFORE } });
      expect((await phone(d, "PUT", tp(t.id, `/proposal-cards/${two.uuid}`), { action: "restore" })).status).toBe(409);
    }, 60_000);

    test("Start work's own write is taken back exactly (Not now); the earlier card keeps its Undo", async () => {
      const t = await planning("Taken back", "rough");
      const one = await written(t.id, "WRITE-ONE");
      const before = (await d.api("GET", tp(t.id))).data.cardWrite;
      // Undo, then Start on that card writes it again with prev; unwrite puts the Undo's state back.
      await phone(d, "PUT", tp(t.id, `/proposal-cards/${one.uuid}`), { action: "undo" });
      const undone = (await d.api("GET", tp(t.id))).data.cardWrite;
      const w = await phone(d, "PUT", tp(t.id, `/proposal-cards/${one.uuid}`), { action: "auto", proposal: one.proposal });
      expect(w.data.cardWrite).toMatchObject({ uuid: one.uuid, prev: undone });
      const back = await phone(d, "PUT", tp(t.id, `/proposal-cards/${one.uuid}`), { action: "unwrite" });
      expect(back.status).toBe(200);
      expect(back.data.body.trim()).toBe("rough");
      expect(back.data.cardWrite).toEqual(undone);
      expect((await phone(d, "PUT", tp(t.id, `/proposal-cards/${one.uuid}`), { action: "unwrite" })).status).toBe(409);
      expect(before.original.body).toBe("rough");
      // A ticket's first card: no cardWrite before, none after.
      const f = await newTicket("First card", { body: "first rough", status: "backlog" });
      const fw = await phone(d, "PUT", tp(f.id, `/proposal-cards/c-first`), { action: "auto", proposal: one.proposal });
      expect(fw.data.cardWrite).toMatchObject({ uuid: "c-first", prev: null });
      const fb = await phone(d, "PUT", tp(f.id, `/proposal-cards/c-first`), { action: "unwrite" });
      expect(fb.status).toBe(200);
      expect(fb.data.body).toBe("first rough");
      expect(fb.data.cardWrite ?? null).toBeNull();
    }, 60_000);

    test("a title renamed by hand stays when the next card writes", async () => {
      const t = await planning("Renamed", "start");
      await written(t.id, "WRITE-ONE");
      expect((await d.api("PATCH", tp(t.id), { title: "My own title" })).status).toBe(200);
      const two = await written(t.id, "WRITE-TWO");
      const now = (await d.api("GET", tp(t.id))).data;
      expect(now).toMatchObject({ title: "My own title", body: "## Goal\nSecond card.", cardWrite: { uuid: two.uuid, keptTitle: true } });
    }, 60_000);

    test("Start work on a card that found the ticket already saying it never writes over a later hand edit", async () => {
      const t = await planning("Written title", "## Goal\nWritten by the card.");
      const card = await written(t.id, "WRITE-ONE");
      const same = (await d.api("GET", tp(t.id))).data;
      expect(same.cardWrite).toMatchObject({ same: card.uuid });
      expect(same.cardWrite.before).toBeUndefined();
      expect((await d.api("PATCH", tp(t.id), { body: "My own edit." })).status).toBe(200);
      // Start work's write (the card route's "auto"), then the move: the edit stays.
      const auto = await phone(d, "PUT", tp(t.id, `/proposal-cards/${card.uuid}`), { action: "auto", proposal: card.proposal });
      expect(auto.status).toBe(200);
      expect(auto.data).toMatchObject({ title: "Written title", body: "My own edit.", cardWrite: { skipped: { uuid: card.uuid, why: "edited" } } });
      // Unedited, the same route writes the card, with Undo.
      const u = await planning("Rough", "rough idea");
      const c2 = await written(u.id, "WRITE-ONE");
      await phone(d, "PUT", tp(u.id, `/proposal-cards/${c2.uuid}`), { action: "undo" });
      expect((await d.api("GET", tp(u.id))).data.body.trim()).toBe("rough idea");
      const w = await phone(d, "PUT", tp(u.id, `/proposal-cards/${c2.uuid}`), { action: "auto", proposal: c2.proposal });
      expect(w.data).toMatchObject({ body: "## Goal\nWritten by the card.", cardWrite: { uuid: c2.uuid, original: { body: "rough idea" } } });
    }, 60_000);

    test("no write on a family move, or in Review", async () => {
      const feature = await newTicket("Its feature");
      const moving = await newTicket("Moving", { body: "stay", partOf: feature.id });
      await written(moving.id, "WRITE-MOVE");
      expect((await d.api("GET", tp(moving.id))).data).toMatchObject({ title: "Moving", body: "stay" });
      const review = await newTicket("In review", { body: "stay" });
      expect((await d.api("PATCH", tp(review.id), { status: "review" })).status).toBe(200);
      await written(review.id, "WRITE-ONE");
      const r = (await d.api("GET", tp(review.id))).data;
      expect(r).toMatchObject({ title: "In review", body: "stay" });
      expect(r.cardWrite ?? null).toBeNull();
    }, 45_000);
  });

  test("follow-up work from a proposal card on a ticket that ran: a new ticket; a run can't start it", async () => {
    // The user's own new ticket is always a main ticket (main: false changes nothing), and a main ticket's card adds
    // steps itself (400 below); a task of a feature (partOf) gets follow-up work as a new step of that feature.
    const feature = { id: await startedFeature(d, SLUG, "The feature") };
    const t = await newTicket("Already ran", { main: false, partOf: feature.id });
    expect(t.main).toBeFalsy();
    await chat(t.id, "PROPOSE more");
    await idle(t.id);
    const refused = await d.api("POST", tp(t.id, "/follow-up-work"), { title: "Next bit", body: "More." }, { "x-ckanban-run": `${SLUG}/${t.id}` });
    expect(refused.status).toBe(403);
    const made = await d.api("POST", tp(t.id, "/follow-up-work"), { title: "⭐ Next bit", body: "More.", start: false, important: true });
    expect(made.status).toBe(201);
    expect(made.data).toMatchObject({ title: "⭐ Next bit", body: "More." });
    expect(made.data.important).toBeUndefined();
    expect(made.data.pinnedAt).toBeFalsy();
    expect(made.data.mainTicket ?? made.data.partOf).toBeTruthy();
    expect(made.data.id).not.toBe(t.id);
    expect(existsSync(join(ticketDir(made.data.id), "ticket.md"))).toBe(true);
    expect((await d.api("POST", tp(t.id, "/follow-up-work"), { body: "no title" })).status).toBe(400);
    expect((await newTicket("Asked not to be main", { main: false })).main).toBe(true);
    const onMain = await d.api("POST", tp(feature.id, "/follow-up-work"), { title: "Next bit", body: "More." });
    expect(onMain.status).toBe(400);
    expect(onMain.data.error).toBe("A main ticket's card updates its own plan: it adds new work as steps itself.");
  }, 30_000);
});

test("a mockup block in a Planning reply is saved to outputs/mockups and listed on the entry", async () => {
  const t = await newTicket("Mockups");
  await chat(t.id, "MOCKUP please");
  const e = await entry(t.id, (x) => x.mockups, "the mockup entry");
  expect(e.mockups).toEqual(["b-blue.html"]);
  expect(e.text).toContain("Here is the idea.");
  expect(e.text).not.toContain("<ckanban-mockup");
  const done = await idle(t.id);
  const file = join(done.outputDir, "mockups", "b-blue.html");
  await until(() => existsSync(file), 10_000, "the mockup file");
  expect(readFileSync(file, "utf8")).toBe('<html><body style="background:blue">Blue</body></html>\n');
  const outputs = await d.api("GET", tp(t.id, "/outputs"));
  expect(outputs.status).toBe(200);
  expect(JSON.stringify(outputs.data)).toContain("b-blue.html");
  const served = await d.api("GET", tp(t.id, "/outputs/mockups/b-blue.html"));
  expect(served.status).toBe(200);
  expect(served.text).toContain("background:blue");
}, 30_000);

describe("chat while a run works", () => {
  test("a second message is queued on the ticket and steers the run; Claude reads it at its next step", async () => {
    const t = await newTicket("Steer me");
    await chat(t.id, "start working");
    await until(async () => (await d.api("GET", tp(t.id))).data.running, 10_000, "the run to start");
    const sent = await chat(t.id, "also check the footer");
    expect(sent.status).toBe(202);
    // Saved on the ticket until Claude reads it (ticket.md `queued`).
    expect(sent.data.queued).toEqual(expect.arrayContaining([expect.objectContaining({ text: "also check the footer", state: "queued", id: expect.any(String), at: expect.any(String) })]));
    await idle(t.id);
    expect((await runsOf(t.id)).length).toBe(1);
    const lines = readJsonl(join(ticketDir(t.id), "activity.jsonl"));
    expect(lines.some((l: any) => JSON.stringify(l.event).includes("Steered:") && JSON.stringify(l.event).includes("also check the footer"))).toBe(true);
  }, 30_000);

  test("queued messages: unknown ids answer 404; Stop from a run of another ticket is refused", async () => {
    const t = await newTicket("Queue edits");
    expect((await d.api("PATCH", tp(t.id, "/queued/nope"), { text: "x" })).status).toBe(404);
    expect((await d.api("DELETE", tp(t.id, "/queued/nope"))).status).toBe(404);
    expect((await d.api("POST", tp(t.id, "/queued/nope"), {})).status).toBe(404);
    const stop = await d.api("POST", tp(t.id, "/stop"), {});
    expect(stop.status).toBe(200);
    expect(stop.data).toMatchObject({ stopped: false });
  });
});

test("drafts: the reply streams as `draft` events, then a final one; `ticket.updated` and `activity` events come too", async () => {
  const s = await listen();
  try {
    const t = await newTicket("Streamed reply");
    await chat(t.id, "stream it");
    await idle(t.id);
    await until(() => s.events.some((e) => e.type === "draft" && e.id === t.id && e.final), 10_000, "the final draft event");
    const drafts = s.events.filter((e) => e.type === "draft" && e.id === t.id);
    expect(drafts.every((e) => e.profile === SLUG && typeof e.text === "string")).toBe(true);
    expect(drafts.some((e) => e.text.startsWith("Work "))).toBe(true);
    expect(drafts.at(-1)).toMatchObject({ text: "" });
    expect(drafts.at(-1).final).toContain("Work complete.");
    expect(s.events.some((e) => e.type === "ticket.updated" && e.ticket?.id === t.id && e.ticket.running)).toBe(true);
    expect(s.events.some((e) => e.type === "activity" && e.profile === SLUG && e.id === t.id)).toBe(true);
  } finally {
    s.stop();
  }
}, 30_000);

describe("slash commands", () => {
  test("GET /commands lists the built-ins and the project's own commands", async () => {
    const t = await newTicket("Commands");
    const r = await d.api("GET", tp(t.id, "/commands"));
    expect(r.status).toBe(200);
    const by = new Map(r.data.map((c: any) => [c.name, c]));
    expect(by.get("compact")).toMatchObject({ kind: "builtin", source: "claude" });
    expect(by.get("context")).toMatchObject({ kind: "builtin", source: "claude" });
    expect(by.get("model")).toMatchObject({ kind: "builtin", source: "board" });
    expect(by.get("effort")).toMatchObject({ kind: "builtin", source: "board" });
    expect(by.get("hello")).toMatchObject({ kind: "command", source: "project", description: "Say hello" });
  });

  test("/model and /effort are the board's own: they set the ticket and leave a notice, no run starts", async () => {
    const t = await newTicket("Model switch");
    const m = await chat(t.id, "/model sonnet");
    expect(m.status).toBe(202);
    expect(m.data).toMatchObject({ model: "sonnet", running: false });
    expect(m.data.notice).toContain("Model set to sonnet");
    expect(ticketFile(t.id).meta.model).toBe("sonnet");
    const e = await chat(t.id, "/effort high");
    expect(e.data).toMatchObject({ effort: "high" });
    // A refused command answers 500 with the reason (a quirk: the board's plain error isn't mapped to 400).
    const bad = await chat(t.id, "/model nonsense");
    expect(bad.status).toBe(500);
    expect(bad.data.error).toStartWith('"nonsense" is not a model name.');
    expect((await chat(t.id, "/effort huge")).status).toBe(500);
    // Commands that would switch Claude Code's session are refused.
    const clear = await chat(t.id, "/clear");
    expect(clear.status).toBe(500);
    expect(clear.data.error).toContain("/clear isn't available here");
    await Bun.sleep(200);
    expect(await runsOf(t.id)).toEqual([]);
    // The next run gets the model.
    await chat(t.id, "go on");
    await idle(t.id);
    const args = (await runsOf(t.id)).at(-1).args as string[];
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
  }, 30_000);

  test("a project command is sent to Claude as `/name args` and shows as a command in the conversation", async () => {
    const t = await newTicket("Hello command");
    expect((await chat(t.id, "/hello world")).status).toBe(202);
    await idle(t.id);
    expect((await runsOf(t.id)).at(-1).prompt).toBe("/hello world");
  }, 30_000);
});

test("the Planning chat: a Backlog ticket moves to Planning and its run may edit files and start huddles", async () => {
  const t = await newTicket("Plan only");
  const sent = await chat(t.id, "let's plan");
  expect(sent.data.status).toBe("planning");
  await idle(t.id);
  const args = (await runsOf(t.id)).at(-1).args as string[];
  const disallowed = args.includes("--disallowedTools") ? args[args.indexOf("--disallowedTools") + 1].split(",") : [];
  for (const tool of ["Edit", "Write", "mcp__ckanban__start_huddle"]) expect(disallowed).not.toContain(tool);
  expect(ticketFile(t.id).meta.status).toBe("planning");
  // The terminal command for the same Planning conversation.
  const cmd = await d.api("POST", tp(t.id, "/planning-command"), {});
  expect(cmd.status).toBe(200);
  expect(cmd.data.command).toContain(t.sessionId ?? (await d.api("GET", tp(t.id))).data.sessionId);
}, 30_000);
