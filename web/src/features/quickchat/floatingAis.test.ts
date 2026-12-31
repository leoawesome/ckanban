import { avatarFor, avatarKey } from "../avatar/avatarLook";
import { expect, test } from "bun:test";
import type { FloatingAi } from "../../lib/api/types/floatingAis";
import { type ChatLike, chatBots, askFace, aiLine, aiName, cantLine, chatPlace, choiceOf, faceId, faceMate, faceNews, facesFit, faceState, firstAi, foldFaces, kindOfId, moveItem, replyLanded, thinkingFaces, withFloating } from "./floatingAis";

const ai = (id: string, over: Partial<FloatingAi> = {}): FloatingAi => {
  const mate = id.startsWith("teammate:");
  return {
    id, kind: mate ? "claude" : (id as FloatingAi["kind"]), teammate: mate ? id.slice(9) : null, name: mate ? "QA lead" : id, does: mate ? "Tries to break it." : null,
    installed: true, signedIn: true, canWork: true, restsTill: null, why: null, floating: !mate, ...over,
  };
};
const chat = (over: Partial<ChatLike>): ChatLike => ({ id: "c1", face: "claude", running: false, ...over });

test("a face id kept from when each Claude account had its own is Claude's", () => {
  expect(["claude:default", "claude:b", "claude", "codex", "teammate:qa"].map(faceId)).toEqual(["claude", "claude", "claude", "codex", "teammate:qa"]);
  expect(["grok", "claude", "teammate:qa"].map(kindOfId)).toEqual(["grok", "claude", "claude"]);
});

test("a teammate has its plain name, software keeps its product name", () => {
  expect(aiName(ai("claude"), { claude: { name: "Clawd" } })).toBe("Claude");
  expect(aiName(ai("claude", { teammate: "momo", name: "Momo" }), {})).toBe("Momo");
  expect(aiName(ai("teammate:qa"), {})).toBe("QA lead");
});

test("the line says what it does, or why it can't answer and until when", () => {
  const noon = new Date(2026, 11, 17, 12).getTime();
  const at = new Date(2026, 11, 17, 17).toISOString();
  expect(aiLine(ai("claude", { teammate: "claude", does: "Works your tickets." }))).toBe("Works your tickets.");
  expect(aiLine(ai("teammate:qa"))).toBe("Tries to break it.");
  const out = ai("teammate:qa", { canWork: false, restsTill: at, why: "Claude C is out of usage." });
  expect([aiLine(out, noon), cantLine(out, noon), faceState(out)]).toEqual(["Resting until 17:00", "resting until 17:00", "resting"]);
  // Out of usage with no known time still rests; signed out or not installed doesn't.
  expect(faceState(ai("codex", { canWork: false, why: "Codex is out of usage." }))).toBe("resting");
  const gone = ai("codex", { canWork: false, signedIn: false, why: "Codex isn't signed in." });
  expect([aiLine(gone), faceState(gone)]).toEqual(["Signed out", "plain"]);
  expect(cantLine(ai("claude"))).toBeNull();
});

test("a teammate keeps its own look", () => {
  expect(faceMate(ai("teammate:momo"), { momo: { animal: "bear" } }).look.animal).toBe("bear");
});

test("the first one is the first that floats, else the first of the list", () => {
  expect(firstAi(null)).toBeNull();
  expect(firstAi([ai("claude", { floating: false }), ai("codex")])?.id).toBe("codex");
  expect(firstAi([ai("claude", { floating: false }), ai("teammate:qa")])?.id).toBe("claude");
});

test("the chooser saves the AIs switched off, the teammates switched on and the order", () => {
  const list = withFloating(withFloating([ai("teammate:qa"), ai("claude"), ai("codex"), ai("teammate:pm")], "codex", false), "teammate:qa", true);
  expect(choiceOf(list, list.slice(0, 1)).expected).toEqual([["teammate:qa", true]]);
  expect(choiceOf(list, [])).toEqual({ expected: [], off: ["codex"], on: ["teammate:qa"], order: ["teammate:qa", "claude", "codex", "teammate:pm"] });
  expect(moveItem([1, 2, 3], 2, 0)).toEqual([3, 1, 2]);
  expect(moveItem([1, 2, 3], 0, 9)).toEqual([2, 3, 1]);
});

test("faces that don't fit fold into +N, which takes the last place", () => {
  expect(facesFit(300, 62)).toBe(4);
  expect(facesFit(10, 62)).toBe(1);
  expect(foldFaces([1, 2, 3], 3)).toEqual({ shown: [1, 2, 3], folded: [] });
  expect(foldFaces([1, 2, 3, 4, 5], 3)).toEqual({ shown: [1, 2], folded: [3, 4, 5] });
  expect(foldFaces([1, 2, 3], 1)).toEqual({ shown: [1], folded: [2, 3] });
});

test("a reply that ends while its face's chat is closed gives that face a dot", () => {
  const seen = new Map<string, ChatLike>();
  expect(replyLanded(seen, chat({ running: true, face: "teammate:qa" }), null)).toBeNull();
  expect(replyLanded(seen, chat({ running: false, face: "teammate:qa" }), null)).toBe("teammate:qa");
  // Open: no dot.
  replyLanded(seen, chat({ running: true }), null);
  expect(replyLanded(seen, chat({ running: false }), "claude")).toBeNull();
  // Never seen replying: no dot (a rename, a load).
  expect(replyLanded(new Map(), chat({ running: false }), null)).toBeNull();
});

test("a home chat (the Chat page) marks no face and isn't kept", () => {
  const seen = new Map<string, ChatLike>();
  const home = { id: "homeqa", botId: "qa", face: "teammate:qa" };
  replyLanded(seen, chat({ ...home, running: true }), null);
  expect(thinkingFaces(seen, null).size).toBe(0);
  expect(replyLanded(seen, chat({ ...home, running: false }), null)).toBeNull();
  expect(seen.size).toBe(0);
});

test("a face thinks while its chat replies and is closed, then shows a new reply until its chat opens", () => {
  const seen = new Map<string, ChatLike>();
  const fresh = new Set<string>();
  const owl = "teammate:owl";
  replyLanded(seen, chat({ face: owl }), null);
  // Replying with the chat closed: thinking. With it open: nothing extra.
  replyLanded(seen, chat({ face: owl, running: true }), null);
  expect(faceNews(owl, thinkingFaces(seen, null), fresh)).toBe("thinking");
  expect(faceNews(owl, thinkingFaces(seen, owl), fresh)).toBeNull();
  // The reply ends while closed: the new reply state.
  const landed = replyLanded(seen, chat({ face: owl, running: false }), null);
  if (landed) fresh.add(landed);
  expect(faceNews(owl, thinkingFaces(seen, null), fresh)).toBe("new reply");
  // Opening the chat clears it (useReplyDots drops the open face's dot).
  fresh.delete(owl);
  expect(faceNews(owl, thinkingFaces(seen, owl), fresh)).toBeNull();
});

test("any chat of a face still replying keeps it thinking, over a new reply", () => {
  const seen = new Map<string, ChatLike>();
  const owl = "teammate:owl";
  replyLanded(seen, chat({ id: "a", face: owl, running: true }), null);
  replyLanded(seen, chat({ id: "b", face: owl, running: true }), null);
  const fresh = new Set([replyLanded(seen, chat({ id: "a", face: owl }), null)!]);
  expect(faceNews(owl, thinkingFaces(seen, null), fresh)).toBe("thinking");
  replyLanded(seen, chat({ id: "b", face: owl }), null);
  expect(faceNews(owl, thinkingFaces(seen, null), fresh)).toBe("new reply");
  expect(thinkingFaces(seen, null).size).toBe(0);
});

const place = (over: Partial<Parameters<typeof chatPlace>[0]>) =>
  chatPlace({ width: 1280, height: 813, cover: 0, faces: true, big: false, box: null, ...over });

test("the chat window sits left of the faces, narrower when the room there is tight", () => {
  expect(place({})).toEqual({ right: 84, width: 400, bottom: 16 });
  expect(place({ cover: 540 })).toEqual({ right: 624, width: 400, bottom: 16 });
  // 1600px wide with the normal 1120px ticket: 380px are left beside the faces.
  expect(place({ width: 1600, cover: 1120 })).toEqual({ right: 1204, width: 380, bottom: 16 });
  // No faces: at the edge left of what covers it.
  expect(place({ faces: false })).toEqual({ right: 16, width: 400, bottom: 16 });
  // Bigger, as far as the room goes.
  expect(place({ big: true })).toEqual({ right: 84, width: 680, bottom: 16 });
});

test("the chat window never lies over the icon column at the left", () => {
  // 721px wide with a wide ticket open: over the ticket, but right of the column.
  for (const width of [721, 844, 1100, 1280]) for (const cover of [0, 400, width - 120]) for (const faces of [false, true]) {
    const p = place({ width, cover, faces, big: true, from: 56 });
    expect(width - p.right - p.width).toBeGreaterThanOrEqual(56 + 16);
    expect(p.width).toBeGreaterThanOrEqual(320);
  }
});

test("the chat window never covers the open ticket's message box", () => {
  // 1280px with the normal 922px ticket: over its details column, ending before the box.
  expect(place({ cover: 922, box: { left: 715, top: 677 } })).toEqual({ right: 581, width: 341, bottom: 16 });
  // The details column is hidden (or narrow): above the box.
  expect(place({ cover: 922, box: { left: 375, top: 677 } })).toEqual({ right: 522, width: 400, bottom: 152 });
  // For every ticket width, with and without the details column, at every size of the window.
  for (const width of [721, 900, 1024, 1280, 1440, 1600, 1920, 2560]) for (const big of [false, true]) for (const faces of [false, true])
    for (let cover = 320; cover <= width - 64; cover += 37) for (const side of [0, 260, 340, 500]) {
      // The ticket's chat column keeps at least 420px (drawerLayout.ts).
      if (side + 420 > cover) continue;
      const height = 813;
      const box = { left: width - cover + side + 17, top: 677 };
      const p = place({ width, height, cover, big, faces, box });
      expect(p.width).toBeGreaterThanOrEqual(320);
      expect(width - p.right - p.width).toBeGreaterThanOrEqual(16);
      expect(p.right).toBeGreaterThanOrEqual(16);
      const clear = width - p.right <= box.left || height - p.bottom <= box.top;
      expect({ width, cover, side, big, faces, clear }).toMatchObject({ clear: true });
    }
});

test("only the unread face celebrates, then returns to its usual state", () => {
  const resting = ai("codex", { canWork: false, restsTill: "2026-12-18T17:00:00Z" });
  expect(faceState(ai("claude"), true)).toBe("done");
  expect(faceState(ai("claude"), false)).toBe("plain");
  expect(faceState(resting, true)).toBe("done");
  expect(faceState(resting, false)).toBe("resting");
});

test("Ask remembers manual switches until a new core revision, including a return to the same agent", () => {
  const faces = [ai("claude"), ai("codex"), ai("teammate:qa")];
  expect(askFace(faces, "codex", 0)).toBe("codex");
  expect(askFace(faces, "codex", 1, "teammate:qa")).toBe("teammate:qa");
  expect(askFace(faces, "1|codex", 1, "claude")).toBe("codex");
  expect(askFace(faces, "1|codex", 3, "claude")).toBe("claude");
  expect(askFace(faces, "3|teammate:gone", 3, "codex")).toBe("codex");
  expect(askFace(faces, "3|teammate:qa", 3, "codex")).toBe("teammate:qa");
});

test("chat choices keep distinct saved bots and drop raw Agents and archived faces", () => {
  const pip = ai("teammate:pip"), jay = ai("teammate:jay");
  const list = [ai("claude"), pip, ai("teammate:archived"), jay];
  expect(chatBots(list, [{ name: "pip" }, { name: "jay" }])).toEqual([pip, jay]);
  expect(chatBots(list, [])).toEqual([]);
});

test("an animal-only bot choice survives a fresh load, separate from the Agent and the clock", () => {
  const id = "a".repeat(32);
  const bot = ai("teammate:" + id, { canWork: false, restsTill: "2099-01-01T00:00:00Z" });
  const saved = { [id]: { animal: "fox" } } as const;
  const mate = faceMate(bot, saved);
  expect(mate.look).toEqual({ ...avatarFor(id), animal: "fox" });
  expect(faceState(bot)).toBe("resting");
  expect(faceMate({ ...bot, kind: "codex" }, saved)).toEqual(mate);
  expect(avatarKey(id)).toBe(id);
  expect(avatarFor({ handle: id }, saved)).toEqual(mate.look);
});
