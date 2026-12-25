import { expect, test } from "bun:test";
import { draftAttachments } from "../../lib/attachText";
import { ownLinks, restoredDraft } from "./rewindText";

const A = "0123456789abcdef0123456789abcdef", B = "fedcba9876543210fedcba9876543210";
const dir = "/Users/x/.claude-kanban/profiles/red/attachments";

test("a picture and a file come back as they were attached, not as a path on the computer", () => {
  const typed = `Look ![Image 1](/api/attachments/${A}.png) and\n[menu (new).pdf](/api/attachments/${B}.pdf)\nthanks`;
  const sent = typed.replaceAll("/api/attachments", dir);
  expect(ownLinks(sent)).toBe(typed);
  expect(draftAttachments(ownLinks(sent)).map((a) => a.kind)).toEqual(["photo", "file"]);
  expect(ownLinks(typed)).toBe(typed);
});

test("folders with spaces or brackets in their name work too", () => {
  for (const d of ["/Volumes/My Disk/board data/attachments", "/Users/x/Boards (old)/attachments"]) {
    expect(ownLinks(`![Image 1](${d}/${A}.png)`)).toBe(`![Image 1](/api/attachments/${A}.png)`);
  }
});

test("the user's own words and links stay as they are", () => {
  for (const s of [
    `see ${dir}/${A}.png`,
    `(${dir}/${A}.png)`,
    `[a](https://example.com/attachments/${A}.png)`,
    `[a](/docs/readme.md) then ${dir}/${A}.png)`,
    `[a](${dir}/notes.png)`,
    `[a](${dir}/${A}.png "title")`,
    `[a](/one\n${dir}/${A}.png)`,
  ]) expect(ownLinks(s)).toBe(s);
  expect(ownLinks(`[a](/docs/x) ![Image 1](${dir}/${A}.png)`)).toBe(`[a](/docs/x) ![Image 1](/api/attachments/${A}.png)`);
});

test("a long message without links is quick", () => {
  const at = performance.now();
  ownLinks("](/a(".repeat(20_000));
  expect(performance.now() - at).toBeLessThan(500);
});

test("the box after a rewind: the message with its picture, above what was typed meanwhile", () => {
  const back = `![Image 1](/api/attachments/${A}.png)`;
  const sent = `![Image 1](${dir}/${A}.png)`;
  expect(restoredDraft(sent, "")).toBe(back);
  expect(restoredDraft(sent, "more")).toBe(`${back}\n\nmore`);
  // The same message is in the box already.
  expect(restoredDraft(sent, back)).toBe(back);
});
