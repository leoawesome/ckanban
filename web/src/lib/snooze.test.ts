import { expect, test } from "bun:test";
import { onlySnoozed, snoozeAgainBody, SNOOZE_FOREVER, snoozedText, snoozeUntil } from "./snooze";

const now = Date.parse("2026-12-25T06:00:00.000Z");
test("a snooze put back by Undo ends when it did before; one whose end has passed isn't put back", () => {
  expect(snoozeAgainBody("2026-12-25T18:00:00.000Z", now)).toEqual({ hours: 12 });
  expect(snoozeAgainBody(SNOOZE_FOREVER, now)).toEqual({ forever: true });
  expect(snoozeAgainBody("2026-12-25T05:59:59.000Z", now)).toBeNull();
  expect(snoozedText(SNOOZE_FOREVER, now)).toBe("Snoozed · until you unsnooze");
});

test("onlySnoozed: the snooze began or ended and the ticket waits for the same thing", () => {
  const a = { kind: "questions", label: "Answer 2 questions", since: "x" };
  expect(onlySnoozed({ attention: a }, { attention: null, snoozed: { attention: { ...a } } })).toBe(true);
  expect(onlySnoozed({ attention: null, snoozed: { attention: a } }, { attention: { ...a } })).toBe(true);
  // Something new ended it, or there was none.
  expect(onlySnoozed({ attention: null, snoozed: { attention: a } }, { attention: { ...a, since: "y" } })).toBe(false);
  expect(onlySnoozed({ attention: null, snoozed: { attention: a } }, { attention: null })).toBe(false);
  expect(onlySnoozed({ attention: a }, { attention: null })).toBe(false);
});

test("a snooze for a day says back in 24h at once, also while the page's clock is half a minute behind", () => {
  expect(snoozedText(snoozeUntil("day"), Date.now() - 30_000)).toBe("Snoozed · back in 24h");
  expect(snoozedText(snoozeUntil("week"))).toMatch(/^Snoozed · until \d+ \w+$/);
});
