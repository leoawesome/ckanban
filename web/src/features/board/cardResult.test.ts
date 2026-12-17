import { expect, test } from "bun:test";
import { cardResult } from "./cardResult";

const note = { ticketId: "a", huddleId: "one", file: "huddles/one/summary.md", at: "now", text: "Closed" };
const closed = { hostTicket: "a", id: "one", status: "closed" as const, summary: note.file };

test("a fresh matching note and a confirmed conclusion deliver only once, in either order", () => {
  for (const noteFirst of [true, false]) {
    const review = cardResult("a", "one");
    expect(review(noteFirst ? { note } : { round: closed })).toBe(false);
    expect(review(noteFirst ? { round: closed } : { note })).toBe(true);
    expect(review({ note })).toBe(false);
  }
});

test("no delivery on load, another host, another review, a missing summary or cancellation", () => {
  const loaded = cardResult("a", "one", note);
  expect(loaded({ round: closed })).toBe(false);
  expect(loaded({ note })).toBe(false);
  for (const h of [{ ...closed, hostTicket: "b" }, { ...closed, id: "two" }, { ...closed, summary: null },
    { ...closed, summary: "other" }, { ...closed, cancelledAt: "now" }, { ...closed, status: "live" as const }]) {
    const review = cardResult("a", "one");
    expect(review({ note })).toBe(false);
    expect(review({ round: h })).toBe(false);
  }
});
