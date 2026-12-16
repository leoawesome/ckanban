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
