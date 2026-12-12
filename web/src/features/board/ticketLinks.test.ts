// Ticket ids in the Tasks tab's saved status text turn into the ticket's title (web/src/features/board/ticketLinks.ts).
import { expect, test } from "bun:test";
import { linkableIdMatches, ticketIdMatches, ticketIdsIn, ticketParts, titleNearby } from "./ticketLinks";
import { MAX_LINKED_IDS } from "../../lib/ticketLinkContext";

const titles = new Map([["t_20261114_ekqu", "Bookshelf size enquiry"], ["t_20261101_ab12", ""]]);

test("plain text stays one piece", () => {
  expect(ticketParts("Nothing to link here.", titles)).toEqual([{ text: "Nothing to link here." }]);
  expect(ticketParts("", titles)).toEqual([]);
});

test("a known id becomes its title, with the text around it kept", () => {
  expect(ticketParts("Note added to t_20261114_ekqu (photo).", titles)).toEqual([
    { text: "Note added to " }, { id: "t_20261114_ekqu", title: "Bookshelf size enquiry" }, { text: " (photo)." },
  ]);
  expect(ticketParts("t_20261114_ekqu", titles)).toEqual([{ id: "t_20261114_ekqu", title: "Bookshelf size enquiry" }]);
});

test("unknown ids stay plain text; several ids each link", () => {
  expect(ticketParts("See t_20990101_zzzz and t_20261114_ekqu, t_20261101_ab12.", titles)).toEqual([
    { text: "See t_20990101_zzzz and " }, { id: "t_20261114_ekqu", title: "Bookshelf size enquiry" }, { text: ", " },
    { id: "t_20261101_ab12", title: "t_20261101_ab12" }, { text: "." },
  ]);
});

test("an id inside a longer word is not a link", () => {
  expect(ticketParts("xt_20261114_ekqu", titles)).toEqual([{ text: "xt_20261114_ekqu" }]);
});

test("ids in paths, URLs, query strings and longer words are not ids", () => {
  const no = [
    "outputs/t_20261212_n3un/notes.md", "https://x/t_20261212_n3un", "xt_20261212_n3un", "t_20261212_n3un/notes.md",
    "t_20261212_n3un.md", "?id=t_20261212_n3un", "t_20261212_n3un_x", "t_20261212_n3un-old", "C:\\t_20261212_n3un", "#t_20261212_n3un",
  ];
  for (const s of no) expect(ticketIdsIn(s)).toEqual([]);
});

test("ids in prose, brackets, backticks and at a sentence end are found", () => {
  expect(ticketIdsIn("See t_20261212_n3un.")).toEqual(["t_20261212_n3un"]);
  expect(ticketIdsIn("(t_20261212_n3un), `t_20261023_s514`")).toEqual(["t_20261212_n3un", "t_20261023_s514"]);
  expect(ticketIdsIn("ckanban ticket t_20261212_n3un; t_20261212_n3un again")).toEqual(["t_20261212_n3un"]);
  expect(ticketIdsIn("**t_20261212_n3un**: done")).toEqual(["t_20261212_n3un"]);
  expect(ticketIdMatches("a t_20261212_n3un")).toEqual([{ id: "t_20261212_n3un", at: 2 }]);
});

test("a title already written next to the id isn't repeated", () => {
  expect(titleNearby("Fix login (", ")", "Fix login")).toBe(true);
  expect(titleNearby("", " “fix LOGIN” is done", "Fix login")).toBe(true);
  expect(titleNearby("See ", " for details", "Fix login")).toBe(false);
});

test("a text links at most its first MAX_LINKED_IDS distinct ids; repeats of those still link", () => {
  const ids = Array.from({ length: 3000 }, (_, i) => `t_20261212_${i.toString(36).padStart(4, "0")}`);
  const text = ids.join("\n") + `\nagain ${ids[0]}`;
  expect(ticketIdsIn(text)).toEqual(ids.slice(0, MAX_LINKED_IDS));
  const linked = linkableIdMatches(text);
  expect(linked.length).toBe(MAX_LINKED_IDS + 1);
  expect(linked.at(-1)!.id).toBe(ids[0]);
  expect(new Set(linked.map((m) => m.id)).size).toBe(MAX_LINKED_IDS);
});

test("the cap is shared across the pieces of one message", () => {
  const ids = Array.from({ length: MAX_LINKED_IDS + 5 }, (_, i) => `t_20261212_${i.toString(36).padStart(4, "0")}`);
  const seen = new Set<string>();
  expect(linkableIdMatches(ids.slice(0, MAX_LINKED_IDS).join(" "), seen).length).toBe(MAX_LINKED_IDS);
  expect(linkableIdMatches(`${ids[MAX_LINKED_IDS]} ${ids[3]}`, seen).map((m) => m.id)).toEqual([ids[3]]);
});

test("ids next to a JSON-escaped line break (tool input shown as JSON) are found", () => {
  // As the run log shows a tool's input: JSON.stringify turns each line break into the two characters \n.
  const input = JSON.stringify({ description: "Main t_20261212_n3un\nOther board: t_20261029_pvof\nt_20200101_zzzz\tend", title: "see \"t_20261212_gv65\"" });
  expect(ticketIdsIn(input)).toEqual(["t_20261212_n3un", "t_20261029_pvof", "t_20200101_zzzz", "t_20261212_gv65"]);
  expect(ticketIdsIn("a\\nt_20261212_n3un\\r\\n")).toEqual(["t_20261212_n3un"]);
});

test("escaped backslashes still read as a path, so ids inside JSON-escaped paths stay plain", () => {
  const no = [
    JSON.stringify("C:\\notes\\t_20261212_n3un\\x"), JSON.stringify("C:\\nt_20261212_n3un"), JSON.stringify("t_20261212_n3un\\notes.md"),
    "outputs/t_20261212_n3un\\nx", "https://x/t_20261212_n3un\\n", "x\\nt_20261212_n3un/notes.md",
  ];
  for (const s of no) expect(ticketIdsIn(s)).toEqual([]);
});
