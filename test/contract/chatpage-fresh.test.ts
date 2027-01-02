/** /clear on the Chat page: the teammate starts anew without the messages before it, nothing is lost, and Undo brings it all back (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { chat, type Fresh, freshKit } from "./fresh-chat";
import { defaultId, fixtureBot } from "./huddle-bots";
import { startMcp } from "./mcp";
import { at, seed } from "./others-chat";
import { MANY_USER_REQUESTS_MS } from "./user-browser";

let f: Fresh;
beforeAll(async () => {
  f = await freshKit("fresh", (home) => {
    seed(home, "two", "t_20261201_rose", "Rose page", "status: backlog\n");
    writeFileSync(join(home, "chat-page/handed.json"), JSON.stringify({ one: { "two/t_20261201_rose": { bot: defaultId, at } } }));
  });
}, 90_000);
afterAll(() => f?.k.stop(), 30_000);

test("a chat without messages has nothing to clear, and nothing is written", async () => {
  expect(await f.fresh()).toEqual({ done: "nothing" });
  expect((await f.view()).entries).toEqual([]);
});

test("the next reply knows its open tickets and kept lines and no word from before, and finds one when it looks", async () => {
  const g = f.gate();
  f.plans({ match: "and now", calls: g.calls, text: "Which word?" }, { match: "secret word", text: "Zorblat, noted." });
  await f.user("PUT", `${chat}/rules`, { revision: 0, text: "- Cakes go to Mia" });
  await f.send("The secret word is Zorblat");
  await f.idle();
  const old = f.file().sessionId;
  expect(await f.fresh()).toMatchObject({ done: "now", id: expect.any(String) });
  // Another window presses it in the same moment: still one line.
  expect(await f.fresh()).toEqual({ done: "nothing" });
  expect(await f.says()).toEqual(["user: The secret word is Zorblat", "reply: Zorblat, noted.", "fresh"]);

  await f.send("What was it, and now?");
  const run = await until(() => f.runs().find(r => r.prompt?.startsWith("What was it, and now?")), 15_000, "the first prompt after clearing the chat");
  expect(f.file().sessionId).not.toBe(old);
  expect(run.prompt).not.toContain("Zorblat");
  for (const part of ["- Cakes go to Mia", "t_20261201_rose on board two", "search_chat"]) expect(run.prompt).toContain(part);
  const mcp = await startMcp(f.k.d, { env: run.env });
  expect((await mcp.call("search_chat", { query: "secret word" })).text).toContain("Zorblat");
  await mcp.close();
  g.open();
  await f.idle();
  // The user's search finds it too, and opens it.
  const hit = (await f.user("GET", `${chat}/search?q=secret`)).data.hits[0];
  expect((await f.user("GET", `${chat}?before=${encodeURIComponent(hit.before)}`)).data.entries[0].text).toBe("The secret word is Zorblat");
}, MANY_USER_REQUESTS_MS);

test("the line holds: a later new session, a restart and another AI bring nothing back", async () => {
  f.plans();
  f.save({ homeSize: { tokens: 200_000, at: Date.now(), turns: 9 } });
  await f.send("Long by now");
  await f.idle();
  let prompt = f.runs().at(-1).prompt;
  expect(prompt).toContain("What was it, and now?");
  expect(prompt).not.toContain("Zorblat");
  f.k.d.kill();
  await f.k.d.exited();
  await f.k.d.respawn();
  f.save({ homeSize: { tokens: 200_000, at: Date.now(), turns: 9 } });
  await f.send("After the restart");
  await f.idle();
  prompt = f.runs().at(-1).prompt;
  expect(prompt).toContain("Long by now");
  expect(prompt).not.toContain("Zorblat");
  // Another model, as another AI, is a session anew.
  fixtureBot(f.k.d, "pip", { provider: "claude", model: "sonnet" });
  await f.send("On another model");
  await f.idle();
  prompt = f.runs().at(-1).prompt;
  expect(prompt).toContain("After the restart");
  expect(prompt).not.toContain("Zorblat");
}, MANY_USER_REQUESTS_MS);

test("a session that got lost after the line carries nothing from before it", async () => {
  const before = f.file();
  f.save({ earlierSessions: [{ sessionId: before.sessionId, endedAt: at, lost: true, carried: true }] });
  await f.fresh();
  await f.send("New talk");
  await f.idle();
  const now = f.file();
  expect(now.earlierSessions.at(-1).lost).toBeUndefined();
  f.save({ sessionId: "00000000-0000-4000-8000-00000000dead" });
  await f.send("Still there?");
  await f.idle();
  const prompt = f.runs().at(-1).prompt;
  expect(prompt).not.toContain("On another model");
}, MANY_USER_REQUESTS_MS);

test("Undo brings back the messages and the very conversation, and is refused once a message was sent", async () => {
  await f.send("My cat is Bilbo");
  await f.idle();
  const [old, says] = [f.file(), await f.says()];
  const { id } = await f.fresh();
  const line = (await f.view()).entries.at(-1);
  expect(line).toMatchObject({ kind: "fresh", id, undo: true });
  expect((await f.undo("nope")).status).toBe(409);
  expect(await f.undo(id).then((r) => [r.status, r.data])).toEqual([200, { done: "now" }]);
  expect(await f.says()).toEqual(says);
  expect((await f.undo(id)).status).toBe(409);
  const count = f.runs().length;
  await f.send("What is my cat called?");
  await f.idle();
  expect(f.file().sessionId).toBe(old.sessionId);
  expect(f.runs().length).toBe(count + 1);
  expect(f.runs().at(-1).prompt).not.toContain("The last messages of this chat");

  const again = await f.fresh();
  await f.send("Hello again");
  const late = await f.undo(again.id);
  expect(late.status).toBe(409);
  expect(late.data.error).toBe("A message was sent since, so this can't be undone. The older messages are still there above the line.");
  await f.idle();
  expect((await f.view()).entries.findLast((e: any) => e.kind === "fresh").undo).toBe(false);
}, MANY_USER_REQUESTS_MS);
