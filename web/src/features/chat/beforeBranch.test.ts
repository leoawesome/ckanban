import { expect, test } from "bun:test";
import { before } from "./branchPoint";

const entry = (at: string, copied?: boolean) => ({ uuid: "u", at, role: "user", kind: "text", text: "hi", ...(copied === undefined ? {} : { copied }) });

test("before: an entry's own copied mark decides, else its time", () => {
  const bp = "2026-12-11T08:17:12.099Z";
  // Times only (Claude, Gemini): older than the branch point is copied history.
  expect(before(entry("2026-12-11T08:05:00Z"), bp)).toBe(true);
  expect(before(entry("2026-12-11T08:17:22Z"), bp)).toBe(false);
  // Grok's whole-minute time looks older than the branch, but the server says it was sent in the copy.
  expect(before(entry("2026-12-11T08:17:00Z", false), bp)).toBe(false);
  expect(before(entry("2026-12-11T08:05:00Z", true), bp)).toBe(true);
  // Not a branched ticket: nothing is old.
  expect(before(entry("2026-12-11T08:05:00Z", true), undefined)).toBe(false);
});
