import { expect, test } from "bun:test";
import type { ClaudeOwn, Connection } from "../../lib/api/types/connections";
import { aiOffReason, boardsText, changeWarning, claudeOwnLine, connectionBadge, connectionHint, connectionSub, pageStatus, removeText, signInLabel, whoText } from "./connectionText";

/** A fake connection as GET /api/connections sends it (design section 6). */
export const conn = (over: Partial<Connection> = {}): Connection => ({
  id: "k1", name: "Notion", slug: "notion", kind: "mcp", url: "https://mcp.notion.com/mcp", status: "connected", error: null,
  readOnly: false, ais: { claude: true, codex: true, gemini: true, grok: true }, automations: true, boards: "all", boardNames: [],
  signedInAt: "2026-12-14T10:00:00Z", usedBy: 0, usedByNames: [], replacesClaude: null, movedFrom: null,
  createdAt: "2026-12-14T10:00:00Z", savedAt: "2026-12-14T10:00:00Z", ...over,
});
const own = (over: Partial<ClaudeOwn> = {}): ClaudeOwn => ({
  name: "claude.ai Gmail", scope: "claude.ai", transport: "http", target: "https://gmail.mcp.claude.com/mcp", status: "connected",
  shareable: true, why: null, sharedAs: null, ...over,
});
const ago = () => "2 min ago";

test("status badge and sign-in button in plain words", () => {
  expect(connectionBadge(conn())).toEqual(["Connected", "ok"]);
  expect(connectionBadge(conn({ status: "pending" }))).toEqual(["Not signed in", "blocked"]);
  expect(connectionBadge(conn({ status: "needs_reconnect" }))).toEqual(["Sign in again", "blocked"]);
  // Moved from an old board tool: the board now keeps the sign-in.
  expect(connectionBadge(conn({ status: "pending", movedFrom: "rocketbots/notion" }))).toEqual(["Sign in again", "blocked"]);
  expect(signInLabel(conn())).toBeNull();
  expect(signInLabel(conn({ readOnly: true }))).toBe("Sign in again");
  expect(signInLabel(conn({ status: "pending" }))).toBe("Sign in");
  expect(signInLabel(conn({ kind: "key", status: "pending" }))).toBeNull();
});

test("boards and the grey line", () => {
  expect(boardsText(conn())).toBe("All boards");
  expect(boardsText(conn({ boards: ["rocketbots"], boardNames: ["Rocketbots"] }))).toBe("Rocketbots board only");
  expect(boardsText(conn({ boards: ["a", "b"], boardNames: ["A", "B"] }))).toBe("A and B");
  expect(boardsText(conn({ boards: ["a", "b", "c"], boardNames: ["A", "B", "C"] }))).toBe("3 boards");
  expect(connectionSub(conn({ usedBy: 1 }), ago)).toBe("All boards · signed in 2 min ago · used by 1 automation");
  expect(connectionSub(conn({ status: "pending", signedInAt: null }), ago)).toBe("All boards");
});

test("hints: why sign in again, read only", () => {
  expect(connectionHint(conn())).toBeNull();
  expect(connectionHint(conn({ readOnly: true }))).toMatch(/only read until you sign in again/);
  expect(connectionHint(conn({ status: "pending", error: "Sign in again: the board now keeps this sign-in" }))).toMatch(/board now keeps/);
});

test("Claude's own rows: shared already, can't share, or shareable", () => {
  expect(claudeOwnLine(own(), [])).toBeNull();
  // Claude runs use the board's copy only when it stands in for this row (connected and on for Claude).
  expect(claudeOwnLine(own({ sharedAs: "k1" }), [conn({ replacesClaude: "claude.ai Gmail" })])).toEqual({ kind: "shared", text: "Also in your connections above as Notion, so Claude runs use that one." });
  // Off for Claude there (the live Linear case): Claude runs keep the claude.ai one.
  const offForClaude = conn({ name: "Linear", readOnly: true, ais: { claude: false, codex: true, gemini: true, grok: true } });
  expect(claudeOwnLine(own({ name: "claude.ai Linear", sharedAs: "k1" }), [offForClaude])).toEqual({ kind: "shared", text: "Also in your connections above as Linear. It's off for Claude there, so Claude runs keep this one." });
  // Not signed in yet there.
  expect(claudeOwnLine(own({ sharedAs: "k1" }), [conn({ status: "pending" })])).toEqual({ kind: "shared", text: "Also in your connections above as Notion. It isn't signed in yet, so Claude runs keep this one." });
  expect(claudeOwnLine(own({ sharedAs: "k1" }), [conn({ status: "needs_reconnect" })])?.text).toMatch(/Claude runs keep this one\.$/);
  expect(claudeOwnLine(own({ shareable: false, why: "Slack only lets in apps your workspace admin approves." }), [])?.kind).toBe("why");
  expect(claudeOwnLine(undefined, [])).toBeNull();
});

test("an AI not installed is greyed with a reason", () => {
  const st = { ais: [{ id: "gemini" as const, name: "Gemini", installed: false }, { id: "codex" as const, name: "Codex", installed: true }] };
  expect(aiOffReason(st, "gemini")).toBe("Gemini isn't installed on this computer");
  expect(aiOffReason(st, "codex")).toBeNull();
  expect(aiOffReason(null, "grok")).toBeNull();
});

test("warning and remove confirm", () => {
  expect(changeWarning("Notion", { claude: true, codex: true, gemini: true, grok: true }, false)).toBe("Any AI turned on here can read and change your Notion data in their runs.");
  expect(changeWarning("Linear", { claude: true, codex: false, gemini: false, grok: true }, true)).toBe("Claude and Grok can only read your Linear data for now. Sign in again to let them change things too.");
  expect(changeWarning("X", { claude: false, codex: false, gemini: false, grok: false }, false)).toBe("No AI can use X now.");
  expect(removeText(conn({ usedBy: 2, usedByNames: ["New issues", "Bugs"] }))).toMatch(/The automations New issues and Bugs will wait/);
  expect(removeText(conn())).not.toMatch(/will wait/);
});

test("no technical words on screen", () => {
  const all = [connectionHint(conn({ readOnly: true })), changeWarning("N", conn().ais, true), removeText(conn({ usedBy: 1 })), connectionSub(conn({ kind: "local" }), ago)].join(" ");
  expect(all).not.toMatch(/\b(MCP|OAuth|scope|pass|token)\b/i);
});

test("the chips in words", () => {
  expect(whoText(conn({ ais: { claude: true, codex: true, gemini: false, grok: false } }))).toBe("On for Claude, Codex and automations. Off for Gemini and Grok.");
  // An AI the user removed isn't named at all.
  expect(whoText(conn({ automations: false }), ["claude", "codex"])).toBe("On for Claude and Codex. Off for automations.");
  expect(changeWarning("X", { claude: true, codex: true, gemini: true, grok: true }, false, ["claude"])).toBe("Claude can read and change your X data in their runs.");
  expect(whoText(conn({ automations: false }))).toBe("On for Claude, Codex, Gemini and Grok. Off for automations.");
});

test("the page header reads as signed in when connected, with or without a time", () => {
  expect(pageStatus(conn(), ago)).toBe("Signed in 2 min ago");
  // Moved from an old automation sign-in (the live Linear): connected, no sign-in time.
  expect(pageStatus(conn({ signedInAt: null }), ago)).toBe("Signed in");
  expect(pageStatus(conn({ status: "pending", signedInAt: null }), ago)).toBe("The board keeps the sign-in once you sign in");
  expect(pageStatus(conn({ kind: "key" }), ago)).toBe("Uses a key you pasted");
  expect(pageStatus(conn({ kind: "local" }), ago)).toBe("A program on this computer");
});

test("a Claude-only row that isn't signed in never says Claude runs keep it", () => {
  // The live claude.ai Linear: needs a sign-in, and the board's Linear is off for Claude.
  const offForClaude = conn({ name: "Linear", ais: { claude: false, codex: false, gemini: false, grok: false } });
  const line = claudeOwnLine(own({ name: "claude.ai Linear", status: "needs_auth", sharedAs: "k1" }), [offForClaude]);
  expect(line).toEqual({ kind: "shared", text: "Also in your connections above as Linear. It's off for Claude there." });
  expect(claudeOwnLine(own({ status: "failed", sharedAs: "k1" }), [conn({ status: "pending" })])?.text).not.toMatch(/keep this one/);
  // When the board's copy stands in for it, Claude runs use that one whatever this row says.
  expect(claudeOwnLine(own({ status: "needs_auth", sharedAs: "k1" }), [conn({ replacesClaude: "claude.ai Gmail" })])?.text).toMatch(/so Claude runs use that one\.$/);
});
