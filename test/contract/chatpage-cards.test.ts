/** The forms and cards of a teammate's chat on the Chat page: shown with its reply, answered by the user alone and once (contracts/api.md, "Forms and cards"). */
import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { all, chat, startChatRoom as start } from "./chat-room";
import { defaultId } from "./huddle-bots";
import { MANY_USER_REQUESTS_MS } from "./user-browser";

type Room = Awaited<ReturnType<typeof start>>;
const FORM = [
  { question: "Which boxes should we sell?", options: [{ label: "Small and large", recommended: true }, { label: "Only small" }], multiSelect: false },
  { question: "What goes into a box?", options: [{ label: "Lemon tart", recommended: true }, { label: "Jam" }], multiSelect: true },
  { question: "When do they go on sale?", options: [{ label: "1 March", recommended: true }, { label: "15 March" }], multiSelect: false },
];
const ANSWERS = "My answers:\n- Which boxes should we sell? → Only small\n- What goes into a box? → Lemon tart; Jam\n- When do they go on sale? → 1 March";
const view = async (p: Room) => (await p.user("GET", chat)).data;
/** Every card of the chat, oldest first. */
const cards = async (p: Room) => ((await view(p)).entries as any[]).flatMap((e) => e.cards ?? []);
const card = async (p: Room, kind: string) => (await cards(p)).findLast((c) => c[kind]);
const press = (p: Room, id: string, what: string, body: object = {}) => p.user("POST", `${chat}/cards/${id}/${what}`, body);

test("a form waits once under Needs you, also after a restart and newer messages, and its answers go in once", async () => {
  const p = await start();
  try {
    await p.reply(1, "Book the card reader", async (_, __, call) => {
      await call("ask_keys", { profile: "one", keys: [{ envName: "CARD_READER_KEY", label: "Card reader key" }], reason: "to book it" });
    });
    await p.reply(2, "Plan the gift boxes", async (_, turn, call) => {
      const r = await call("ask_questions", { title: "Spring gift boxes", questions: FORM });
      expect(r.isError, r.text).toBeFalsy();
      // Its own pass can't press anything.
      const own = { authorization: `Bearer ${turn.env.CKANBAN_TEAM_TOKEN}` };
      expect((await p.d.api("POST", `${chat}/cards/1.x/claim`, {}, own)).status).toBe(403);
    });
    const [q, ...more] = await p.list();
    expect(more).toEqual([]);
    expect(q).toMatchObject({ bot: defaultId, title: "Spring gift boxes", form: { count: 3 } });
    const form = await card(p, "questions");
    expect(form).toMatchObject({ uuid: q.form.card, questions: FORM.map((x) => ({ question: x.question })), ask: { id: q.id, rev: q.rev } });

    // The teammate goes on with something else below it, then the board restarts.
    expect((await press(p, (await card(p, "keys")).uuid, "keys", { self: true })).status).toBe(200);
    await p.idle(3);
    p.d.kill();
    await p.d.exited();
    await p.d.respawn();
    expect(await p.list()).toMatchObject([{ id: q.id }]);
    expect((await card(p, "questions")).ask).toMatchObject({ id: q.id });

    // A double tap, then another window with other answers.
    const body = { text: ANSWERS, typed: false, rev: q.rev, requestId: crypto.randomUUID() };
    const two = await Promise.all([0, 1].map(() => p.user("POST", `${all}/${q.id}/answer`, body)));
    expect(two.map((r) => r.status)).toEqual([200, 200]);
    expect((await p.user("POST", `${all}/${q.id}/answer`, { ...body, text: "My answers:\n- other", requestId: crypto.randomUUID() })).status).toBe(409);
    await p.idle(4);
    expect(p.prompts()).toHaveLength(4);
    expect(p.prompts()[3].prompt).toStartWith(ANSWERS);
    expect(await p.list()).toEqual([]);
    expect(await card(p, "questions")).toMatchObject({ done: { state: "answered", text: ANSWERS } });
    expect((await p.said()).filter((e) => e.text === ANSWERS)).toMatchObject([{ form: true }]);

    // A message typed instead closes it, as in a ticket.
    await p.reply(5, "And for summer?", async (_, __, call) => void (await call("ask_questions", { questions: FORM })));
    expect(await p.list()).toHaveLength(1);
    await p.reply(6, "Forget it", async () => {});
    expect(await p.list()).toEqual([]);
    expect(await card(p, "questions")).toMatchObject({ done: { state: "replied" } });
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);

test("a proposed ticket and a copy of a ticket are made by the user's press, once, and the teammate hears of it", async () => {
  const p = await start();
  try {
    const cake = (await p.d.api("POST", "/api/profiles/one/tickets", { title: "Cake page", body: "Larger photos", status: "backlog" })).data;
    await p.reply(1, "Any ideas?", async (_, __, call) => {
      expect((await call("propose_ticket", { title: "No board named", description: "x" })).isError).toBe(true);
      expect((await call("propose_ticket", { profile: "one", title: "Nobody does it", description: "x", teammate: "nobody" })).isError).toBe(true);
      expect((await call("propose_branch", { profile: "one", reason: "which one?" })).isError).toBe(true);
      for (const [tool, a] of [["propose_ticket", { profile: "one", title: "Pickup times", description: "Slots of 15 minutes", teammate: defaultId }], ["propose_branch", { profile: "one", ticket: cake.id, reason: "Two photos in a row" }]] as const) {
        const r = await call(tool, a);
        expect(r.isError, r.text).toBeFalsy();
      }
    });
    const idea = await card(p, "proposal"), copy = await card(p, "branch");
    expect(idea.proposal).toMatchObject({ board: "one", boardName: "ONE", title: "Pickup times", teammateName: expect.stringMatching(/^@/) });
    expect(copy.branch).toMatchObject({ board: "one", ticketId: cake.id, title: "Cake page" });
    expect((await p.d.api("POST", `${chat}/cards/${idea.uuid}/claim`, {})).status).toBe(403);

    // Two windows press at once: one takes it. Given back, it can be pressed again.
    const both = await Promise.all([press(p, idea.uuid, "claim"), press(p, idea.uuid, "claim")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const taken = both.find((r) => r.status === 200)!.data.taken;
    expect((await press(p, idea.uuid, "done", { state: "dismissed", taken: taken + 1 })).status).toBe(409);
    expect((await press(p, idea.uuid, "release", { taken })).status).toBe(200);
    const again = (await press(p, idea.uuid, "claim")).data.taken;
    const made = (await p.user("POST", "/api/profiles/one/tickets", { title: "Pickup times", body: "x", status: "backlog" })).data;
    expect((await press(p, idea.uuid, "done", { state: "backlog", board: "one", ticketId: "t_none", taken: again })).status).toBe(404);
    expect((await press(p, idea.uuid, "done", { state: "backlog", board: "one", ticketId: made.id, taken: again })).status).toBe(200);
    expect((await press(p, idea.uuid, "claim")).status).toBe(409);
    expect(await card(p, "proposal")).toMatchObject({ done: { state: "backlog", ticketId: made.id, title: "Pickup times" } });

    await p.reply(2, "Thanks", async (_, turn) => {
      expect(turn.prompt).toContain(`it is ticket ${made.id} on board one now, in Backlog, not started`);
    });
    expect(p.file().homeTell ?? []).toEqual([]);
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);

test("a key goes from its box to the board's keys, and is in no file of the chat, no log and nothing the teammate reads", async () => {
  const p = await start();
  const SECRET = "sk-practice-4f9a77c1e2";
  try {
    await p.reply(1, "Book the card reader", async (_, __, call) => {
      const r = await call("ask_keys", { profile: "one", keys: [{ envName: "CARD_READER_KEY", label: "Card reader key" }], reason: "to book it" });
      expect(r.isError, r.text).toBeFalsy();
    });
    const box = await card(p, "keys");
    expect(box.keys).toMatchObject({ board: "one", boardName: "ONE" });
    const give = { keys: { CARD_READER_KEY: SECRET } };
    expect((await p.d.api("POST", `${chat}/cards/${box.uuid}/keys`, give)).status).toBe(403);
    const sent = await press(p, box.uuid, "keys", give);
    expect(sent.status, sent.text).toBe(200);
    expect(sent.text).not.toContain(SECRET);
    await p.idle(2);
    expect(await card(p, "keys")).toMatchObject({ done: { saved: ["CARD_READER_KEY"] } });
    expect((await press(p, box.uuid, "keys", { keys: { CARD_READER_KEY: "another" } })).status).toBe(409);
    expect(p.prompts()[1].prompt).toContain("CARD_READER_KEY");
    expect(JSON.stringify(p.prompts())).not.toContain(SECRET);
    expect(p.d.log()).not.toContain(SECRET);
    expect(JSON.stringify(await view(p))).not.toContain(SECRET);
    const holds = [...new Glob("**/*").scanSync({ cwd: p.d.home, dot: true, onlyFiles: true })].filter((f) => readFileSync(join(p.d.home, f)).includes(SECRET));
    expect(holds).toHaveLength(1);
    expect(holds[0]).not.toContain("chat");
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);

test("a deletion that stopped halfway and a key that is saved already are told as they are, and an automation is saved once", async () => {
  const p = await start();
  try {
    const make = async (title: string) => (await p.d.api("POST", "/api/profiles/one/tickets", { title, body: "", status: "backlog" })).data.id as string;
    const a = await make("Old menu"), b = await make("Older menu");
    await p.reply(1, "Clean up", async (_, __, call) => {
      for (const [tool, x] of [["propose_delete", { profile: "one", ids: [a, b], reason: "both are old" }], ["ask_keys", { profile: "one", keys: [{ envName: "OVEN_KEY", label: "Oven key" }], reason: "to read the oven" }]] as const) {
        const r = await call(tool, x);
        expect(r.isError, r.text).toBeFalsy();
      }
    });
    const gone = await card(p, "deletion"), box = await card(p, "keys");
    expect(box.keys.replace).not.toBe(true);
    const { taken } = (await press(p, gone.uuid, "claim")).data;
    expect((await p.user("DELETE", `/api/profiles/one/tickets/${a}`)).status).toBeLessThan(300);
    expect((await press(p, gone.uuid, "done", { state: "deleted", ids: [a], taken })).status).toBe(200);
    expect((await press(p, box.uuid, "keys", { keys: { OVEN_KEY: "practice-1" } })).status).toBe(200);
    await p.idle(2);
    expect(p.prompts()[1].prompt).toContain(`it stopped halfway. Still there: ${b}.`);

    await p.reply(3, "And a new key", async (_, __, call) => {
      const r = await call("ask_keys", { profile: "one", keys: [{ envName: "OVEN_KEY", label: "Oven key" }], reason: "the old one ran out", replace: true });
      expect(r.isError, r.text).toBeFalsy();
    });
    expect((await card(p, "keys")).keys.replace).toBe(true);

    const loop = { name: "Orders", enabled: false, service: "Shop", passes: [], script: "echo '[]'", everyMinutes: 60, column: "backlog", autoStart: false, askClaude: { on: false, prompt: "" }, instructions: "Look at {{link}}", requestId: crypto.randomUUID() };
    const saved = [await p.user("POST", "/api/profiles/one/loops", loop), await p.user("POST", "/api/profiles/one/loops", loop)];
    expect(saved.map((r) => r.status), saved[0]!.text).toEqual([201, 200]);
    expect(saved[1]!.data.id).toBe(saved[0]!.data.id);
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);

test("a message to someone else waits for the user's Send, and a waiting message of the user's can be changed or taken back", async () => {
  const p = await start();
  try {
    await p.reply(1, "Answer Nora", async (_, turn, call) => {
      const r = await call("offer_message", { to: "Nora", where: "Gmail", text: "Hi Nora, yes.", about: "her question" });
      expect(r.isError, r.text).toBeFalsy();
      const own = { authorization: `Bearer ${turn.env.CKANBAN_TEAM_TOKEN}` };
      const id = (await p.file()).sendCards[0].id;
      expect((await p.d.api("POST", `${chat}/sends/${id}/send`, { text: "Hi Nora, yes." }, own)).status).toBe(403);
    });
    const [s] = (await view(p)).sends;
    expect(s).toMatchObject({ to: "Nora", text: "Hi Nora, yes.", state: "waiting" });
    expect(p.prompts()).toHaveLength(1);
    const dismissed = await p.user("POST", `${chat}/sends/${s.id}/dismiss`, {});
    expect(dismissed.status, dismissed.text).toBe(200);

    p.hold();
    await p.send("First");
    await p.turn(2);
    await p.send("Second");
    await p.send("Third");
    const waits = (await p.said()).filter((e) => e.queued);
    expect(waits.map((e) => e.text)).toEqual(["Second", "Third"]);
    const id = (e: any) => e.uuid.slice(defaultId.length + 1);
    expect((await p.user("PUT", `${chat}/queued/${id(waits[0])}`, { text: "Second, but better" })).status).toBe(200);
    expect((await p.user("DELETE", `${chat}/queued/${id(waits[1])}`)).status).toBe(200);
    expect((await p.user("DELETE", `${chat}/queued/${id(waits[1])}`)).status).toBe(409);
    p.go();
    await p.idle(3);
    expect(p.prompts().at(-1).prompt).toStartWith("Second, but better");
    expect((await p.said()).map((e) => e.text)).toEqual(["Answer Nora", "First", "Second, but better"]);
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);
