import { expect, test } from "bun:test";
import { draftAttachments } from "../../lib/attachText";
import { laterLine, ownLinks, putBackLabel, putBackText, restoredDraft, staysLine } from "./rewindText";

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

test("the question counts his own message too", () => {
  expect([0, 1, 3].map(laterLine)).toEqual(["Only this message is removed", "This message and 1 later one are removed", "This message and 3 later ones are removed"]);
});

test("what stays: only the places that apply, a name for one file and a number for more", () => {
  const picnic = { project: ["site/picnic.html"], outputs: ["picnic.html"] };
  expect(staysLine(picnic)).toBe("The newer picnic.html stays in your project folder and in Outputs.");
  expect(staysLine(picnic, { still: true })).toBe("The newer picnic.html is still in your project folder and in Outputs.");
  expect(staysLine({ ...picnic, outputs: [] })).toBe("The newer picnic.html stays in your project folder.");
  expect(staysLine({ ...picnic, project: [] }, { still: true })).toBe("The newer picnic.html is still in Outputs.");
  expect(staysLine({ project: ["a.html", "b.html"], outputs: ["b.html", "a.html"] })).toBe("2 newer files stay in your project folder and in Outputs.");
  expect(staysLine({ project: ["a.html", "b.html"], outputs: ["b.html"] }, { still: true })).toBe("2 newer files are still in your project folder and 1 in Outputs.");
  expect(staysLine({ project: ["a.html"], outputs: ["b.html"] })).toBe("1 newer file stays in your project folder and 1 in Outputs.");
  // Two files with the same name are two files.
  expect(staysLine({ project: ["a/index.html", "b/index.html"], outputs: [] })).toBe("2 newer files stay in your project folder.");
  // A task's work goes into its main ticket's copy.
  expect(staysLine(picnic, { task: true })).toBe("The newer picnic.html stays in the main ticket's copy of the folder and in Outputs.");
  for (const none of [undefined, null, { project: [], outputs: [] }]) expect([staysLine(none), putBackLabel(none)]).toEqual([null, null]);
});

test("the button's message names every file and place, and asks to keep others' changes", () => {
  const one = { project: ["site/picnic.html"], outputs: ["picnic.html"] };
  expect(putBackLabel(one)).toBe("Put it back there too");
  expect(putBackLabel({ project: ["a.html"], outputs: ["b.html"] })).toBe("Put them back there too");
  expect(putBackText(one)).toBe("I rewound this chat, so this file is the earlier version again in this ticket's folder (or gone, if it was new). Please make these copies the same, and keep changes others made there since:\n\n- my project folder: `site/picnic.html`\n- Outputs: `picnic.html`");
  expect(putBackText({ project: ["a.html", "b.html"], outputs: [] }, true)).toBe("I rewound this chat, so these files are the earlier version again in this ticket's folder (or gone, if they were new). Please make these copies the same, and keep changes others made there since:\n\n- the main ticket's copy of the folder: `a.html`, `b.html`");
});
