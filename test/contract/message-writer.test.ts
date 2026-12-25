// Outside-in contract: every message in a run log says who wrote it (`by`, contracts/data-files.md, the run log), so a
// reader such as Dreaming never takes the board's, a button's or another AI's words for the user's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const P = "/api/profiles/writer";
const UI = { "x-ckanban-source": "ui" };

beforeAll(async () => {
  d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1" } });
  expect((await d.api("POST", "/api/profiles", { name: "Writer", path: d.project })).status).toBe(201);
  writeRemoteJson(d.home, true);
}, 60_000);
afterAll(async () => { await d?.stop(); }, 30_000);

type Line = { by?: string; typed?: string; event: { type: string; message?: { content: unknown } } };
const words = (l: Line) => {
  const c = l.event.message?.content;
  return typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text ?? "").join("") : "";
};
const lines = (file: string) => {
  try {
    return readFileSync(join(d.home, "profiles/writer", file), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Line);
  } catch {
    return [];
  }
};
/** The mark on the line of the message that starts with `text`, once it is in the log. */
const mark = async (file: string, text: string) => {
  const l = await until(() => lines(file).find((x) => x.event.type === "user" && words(x).startsWith(text)), 30_000, `"${text}" in the log`);
  // It stays beside the event: the AI's own text never has it.
  expect(words(l)).not.toContain(`"by"`);
  return { by: l.by, typed: l.typed };
};
const quiet = (path: string) => until(async () => {
  const t = (await d.api("GET", path)).data;
  return t.sessionId && !t.running && !(t.queued ?? []).length && !t.waiting ? t : null;
}, 30_000, `${path} to be quiet`);

test("a ticket's messages say who wrote them", async () => {
  expect((await d.api("POST", "/api/snippets", { name: "short", text: "Make it short and easy to read.", scope: "global" })).status).toBe(201);
  const t = (await d.api("POST", `${P}/tickets`, { title: "Who wrote it", body: "", status: "review" })).data.id as string;
  const log = `tickets/${t}/activity.jsonl`;
  const sent = async (text: string, more: object, headers: Record<string, string> = UI) => {
    expect((await d.api("POST", `${P}/tickets/${t}/chat`, { text, ...more }, headers)).status).toBe(202);
    const m = await mark(log, text);
    await quiet(`${P}/tickets/${t}`);
    return m;
  };
  expect(await sent("Paint it blue", { typed: true })).toEqual({ by: "user", typed: undefined });
  expect(await sent("Please try again", { typed: false })).toEqual({ by: "button", typed: undefined });
  expect(await sent("My comments on the page: 1. Too big", { typed: false, own: "Too big" })).toEqual({ by: "user", typed: "Too big" });
  expect(await sent("Make it short and easy to read.", { typed: true })).toEqual({ by: "button", typed: undefined });
  expect(await sent("Red please. Make it short and easy to read.", { typed: true })).toEqual({ by: "user", typed: "Red please." });
  // A sender that doesn't say who it is isn't the user, even when it claims the words were typed.
  expect(await sent("Nobody said who", { typed: true }, {})).toEqual({ by: "unknown", typed: undefined });
  expect((await sent("From another session", {}, { "x-ckanban-source": "outside:claude-code" })).by).toBe("ai");
}, 90_000);

test("a run's own instructions are the board's", async () => {
  const t = (await d.api("POST", `${P}/tickets`, { title: "Runs by itself", body: "Do it", status: "ready" })).data.id as string;
  const l = await until(() => lines(`tickets/${t}/activity.jsonl`).find((x) => x.event.type === "user" && words(x).includes("Runs by itself")), 30_000, "the first prompt");
  expect(l.by).toBe("board");
}, 60_000);

test("a quick chat's messages too", async () => {
  const c = (await phone(d, "POST", `${P}/chats`, { text: "What is this", typed: true }, UI)).data.id as string;
  const log = `chats/${c}.activity.jsonl`;
  expect((await mark(log, "What is this")).by).toBe("user");
  await quiet(`${P}/chats/${c}`);
  expect((await phone(d, "POST", `${P}/chats/${c}/messages`, { text: "That reply stopped", typed: false }, UI)).status).toBe(200);
  expect((await mark(log, "That reply stopped")).by).toBe("button");
}, 60_000);
