import { expect, test } from "bun:test";
import type { FloatingAi } from "../../lib/api/types/floatingAis";
import { type ChatLike, aiLine, aiName, botOfId, chatAiId, chatPlace, choiceOf, facesFit, firstAi, foldFaces, moveItem, replyLanded, withFloating } from "./floatingAis";

const ai = (id: string, floating = true): FloatingAi => {
  const claude = id.startsWith("claude:");
  const letter = claude ? (id === "claude:default" ? "A" : id.slice(7).toUpperCase()) : null;
  return {
    id, kind: claude ? "claude" : (id as FloatingAi["kind"]), name: claude ? `Claude ${letter}` : id, account: claude ? id.slice(7) : null,
    letter, installed: true, signedIn: true, floating,
  };
};
const chat = (over: Partial<ChatLike>): ChatLike => ({ id: "c1", running: false, ...over });

test("a chat with no AI counts as Claude A (old chats show under the first Claude face)", () => {
  expect(chatAiId({})).toBe("claude:default");
  expect(chatAiId({ ai: "claude:b" })).toBe("claude:b");
  expect(botOfId("claude:b")).toBe("claude");
  expect(botOfId("grok")).toBe("grok");
});

test("names follow the user's name for each bot, with the account letter for Claude", () => {
  expect(aiName(ai("claude:b"), {})).toBe("Claude B");
  expect(aiName(ai("claude:b"), { claude: { name: "Clawd" } })).toBe("Clawd B");
  expect(aiName(ai("codex"), {})).toBe("Codex");
  expect(aiLine({ kind: "claude", letter: "B", signedIn: false })).toBe("Claude · account B · signed out");
});

test("the first AI is the first that floats, else the first on this Mac", () => {
  expect(firstAi(null)).toBeNull();
  expect(firstAi([ai("claude:default", false), ai("codex")])?.id).toBe("codex");
  expect(firstAi([ai("claude:default", false), ai("codex", false)])?.id).toBe("claude:default");
});

test("the chooser saves only the switched-off ids and the order", () => {
  const list = withFloating([ai("claude:default"), ai("claude:b"), ai("codex")], "claude:b", false);
  expect(choiceOf(list)).toEqual({ off: ["claude:b"], order: ["claude:default", "claude:b", "codex"] });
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

test("a reply that ends while its AI's chat is closed gives that AI a dot", () => {
  const seen = new Map<string, boolean>();
  expect(replyLanded(seen, chat({ running: true, ai: "claude:b" }), null)).toBeNull();
  expect(replyLanded(seen, chat({ running: false, ai: "claude:b" }), null)).toBe("claude:b");
  // Open: no dot.
  replyLanded(seen, chat({ running: true }), null);
  expect(replyLanded(seen, chat({ running: false }), "claude:default")).toBeNull();
  // Never seen replying: no dot (a rename, a load).
  expect(replyLanded(new Map(), chat({ running: false }), null)).toBeNull();
});

test("the chat window sits left of the faces when it fits, else right of them, never off screen", () => {
  // Board only: beside the faces.
  expect(chatPlace({ width: 1280, cover: 0, faces: true, big: false })).toEqual({ right: 84, width: 400 });
  // A 540px ticket: still beside the faces, left of it.
  expect(chatPlace({ width: 1280, cover: 540, faces: true, big: false })).toEqual({ right: 624, width: 400 });
  // A 922px ticket leaves no room: right of the faces, over the ticket panel.
  expect(chatPlace({ width: 1280, cover: 922, faces: true, big: false })).toEqual({ right: 522, width: 400 });
  // No faces: at the edge left of what covers it.
  expect(chatPlace({ width: 1280, cover: 0, faces: false, big: false })).toEqual({ right: 16, width: 400 });
  // Bigger, never wider than the screen.
  expect(chatPlace({ width: 600, cover: 0, faces: true, big: true }).width).toBe(568);
});
