import { describe, expect, test } from "bun:test";
import { blankReply } from "./simplifyText";

const reply = (text: string, more: Record<string, unknown> = {}) => ({ uuid: "u", at: "2026-12-13T09:00:00Z", role: "assistant", kind: "text", text, ...more });
const RESULT = 'CKANBAN_RESULT: {"status":"questions","prUrl":null,"summary":"Asked."}';

describe("blankReply", () => {
  test("a reply that is only the result line draws nothing", () => {
    expect(blankReply(reply(RESULT))).toBe(true);
    expect(blankReply(reply(`\n${RESULT}\n`, { replies: ["ok"] }))).toBe(true);
  });
  test("text, a card or output files keep the row", () => {
    expect(blankReply(reply(`Done.\n\n${RESULT}`))).toBe(false);
    expect(blankReply(reply(RESULT, { questions: [{ question: "Q?" }] }))).toBe(false);
    expect(blankReply(reply(RESULT, { mockups: ["a.html"] }))).toBe(false);
    expect(blankReply(reply(RESULT), true)).toBe(false);
  });
  test("only Claude's text replies", () => {
    expect(blankReply({ ...reply(""), role: "user" })).toBe(false);
    expect(blankReply({ ...reply(""), kind: "board" })).toBe(false);
  });
});
