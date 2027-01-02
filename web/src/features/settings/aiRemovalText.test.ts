import { expect, test } from "bun:test";
import type { AiRemoval, RemovalTeammate } from "../../lib/api/types/providers";
import type { HandoverItem } from "../../lib/api/types/huddle";
import { choices, NO_PICKS, removalBody, takeNote, teammateNote, undoneText, unused } from "./aiRemovalText";

const item = (key: string, over: Partial<HandoverItem> = {}) => ({ key, title: key, board: "shop", boardName: "Shop", takers: ["cody", "mira", "pip"], suggested: "pip", ...over }) as unknown as HandoverItem;
const mate = (id: string, over: Partial<RemovalTeammate> = {}): RemovalTeammate =>
  ({ id, handle: id, label: id, hidden: false, preset: "move", jobs: [], desks: [], default: null, working: 0, ...over });
const view = (teammates: RemovalTeammate[], over: Partial<AiRemoval> = {}): AiRemoval =>
  ({ ai: "codex", name: "Codex", canRemove: true, why: null, version: "v1", next: { ai: "claude", name: "Claude" }, teammates, people: [], tickets: [], stays: [], claudeOnly: [], ...over });

test("the body names every choice, and nobody who leaves takes anything", () => {
  const v = view([mate("cody", { preset: "delete", desks: [item("t1"), item("t2", { running: true } as never)] }), mate("mira")]);
  const c = choices(v, NO_PICKS);
  expect(c.items.map((i) => i.key)).toEqual(["t2", "t1"]);
  expect(c.items[0].takers).toEqual(["mira", "pip"]);
  expect(removalBody(v, NO_PICKS)).toEqual({ version: "v1", teammates: { cody: "delete", mira: "move" }, takers: { t1: "pip", t2: "pip" } });
  // @mira was picked for one, then is deleted too: the pick no longer stands.
  const p = { ...NO_PICKS, takers: { t1: "mira" } };
  expect(removalBody(v, p).takers.t1).toBe("mira");
  expect(removalBody(v, { ...p, fate: { mira: "delete" } })).toEqual({ version: "v1", teammates: { cody: "delete", mira: "delete" }, takers: { t1: "pip", t2: "pip" } });
  // Moved instead: it keeps its tickets, so nobody takes them.
  expect(removalBody(v, { ...NO_PICKS, fate: { cody: "move" } }).takers).toEqual({});
});

test("deleting the default teammate asks for a new one that stays", () => {
  const v = view([mate("cody", { preset: "delete", default: { takers: ["cody", "mira", "pip"], suggested: "pip" } as never }), mate("mira")]);
  expect(choices(v, NO_PICKS)).toMatchObject({ needsDefault: true, defaults: ["mira", "pip"], newDefault: "pip" });
  expect(removalBody(v, { ...NO_PICKS, default: "mira" }).default).toBe("mira");
  expect(removalBody(v, { ...NO_PICKS, default: "mira", fate: { mira: "delete" } }).default).toBe("pip");
  expect(removalBody(v, { ...NO_PICKS, fate: { cody: "move" } })).not.toHaveProperty("default");
});

test("a moved teammate's line names the ticket that restarts", () => {
  const m = mate("mira", { desks: [item("Opening hours", { running: true } as never), item("Menu")] });
  expect(teammateNote(m, "move", "Claude")).toEqual({ text: "Keeps its instructions, 2 open tickets. “Opening hours” is working now and restarts on Claude", warn: true });
  expect(teammateNote(m, "delete", "Claude").warn).toBe(false);
});

test("nothing uses it, and what Undo left as it is", () => {
  expect(unused(view([]))).toBe(true);
  expect(unused(view([mate("cody")]))).toBe(false);
  expect(undoneText("Codex", 0, [])).toBeNull();
  expect(undoneText("Codex", 1, ["cody"])).toBe("Codex is back. 1 ticket stays with who has it now, and @cody stays deleted.");
});

test("AI removal shows the reason for a desk and a task", () => {
  const desk = item("one", { kind: "desk", state: "need", attention: { kind: "blocked", label: "Blocked", since: "" } });
  const task = item("two", { kind: "task", state: "need", outcome: "needs_input" });
  expect(takeNote({ ...desk, desk: true }, [desk, task], null).text).toBe("Blocked");
  expect(takeNote({ ...task, desk: true }, [desk, task], null).text).toBe("Has a question");
});

test("a stalled handover still warns that the run stops", () => {
  const label = "Stalled · no output for 12 min";
  const i = item("one", { kind: "desk", state: "working", running: true, attention: { kind: "stalled", label, since: "" } });
  expect(takeNote({ ...i, desk: true }, [i], "pip")).toEqual({ text: `${label}: it stops, then @pip carries on`, warn: true });
});
