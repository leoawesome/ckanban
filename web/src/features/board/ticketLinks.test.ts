// Ticket ids in the Tasks tab's saved status text turn into the ticket's title (web/src/features/board/ticketLinks.ts).
import { expect, test } from "bun:test";
import { ticketIdMatches, ticketIdsIn, ticketParts, titleNearby } from "./ticketLinks";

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
