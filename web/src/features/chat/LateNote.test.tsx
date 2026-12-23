import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LateNote } from "./LateNote";

const at = (h: number, m: number) => new Date(2026, 11, 23, h, m).toISOString();
const words = (note: { at: string; text: string; guess?: string | null }) => renderToStaticMarkup(createElement(LateNote, { note })).replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]+>/g, "|");

test("the late note adds the new guess and says there is nothing to do", () => {
  const text = "Taking longer than usual. Tests have taken 8 min so far, usually 4.";
  expect(words({ at: at(14, 24), text, guess: at(14, 45) })).toContain(`${text} New guess: 14:45.|`);
  expect(words({ at: at(14, 24), text, guess: at(14, 45) })).toContain("|From the board, 14:24. Nothing for you to do.|");
  // Written after its own guess (the run was quiet before): no time.
  expect(words({ at: at(14, 50), text, guess: null })).not.toContain("New guess");
});
