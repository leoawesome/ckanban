import { afterEach, expect, test } from "bun:test";
import { onlySnoozed, shortSnoozes, snoozeAgainBody, snoozeBody, SNOOZE_FOREVER, snoozedText, snoozeEndText, snoozeMorning, snoozeUntil, snoozeWords } from "./snooze";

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

const zone = process.env.TZ;
afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
/** A moment on this device's clock. */
const at = (d: number, h: number, m = 0, month = 12) => new Date(2026, month - 1, d, h, m).getTime();

test("the morning choice is tomorrow 9:00 from 5:00 on, and 9:00 the same day in the night before that", () => {
  for (const [now, day, words] of [
    [at(25, 18), 26, "until tomorrow 9:00"], [at(25, 23, 59), 26, "until tomorrow 9:00"],
    [at(26, 0, 0), 26, "until 9:00 today"], [at(26, 0, 30), 26, "until 9:00 today"], [at(26, 4, 59), 26, "until 9:00 today"],
    [at(26, 5, 0), 27, "until tomorrow 9:00"], [at(26, 7), 27, "until tomorrow 9:00"], [at(31, 20), 32, "until tomorrow 9:00"],
  ] as const) {
    const morning = snoozeMorning(now);
    expect(Date.parse(morning.until)).toBe(at(day, 9));
    expect(shortSnoozes(now).map((s) => s.label)).toEqual(["Snooze for an hour", `Snooze ${words}`]);
    expect(snoozeWords(morning, now)).toBe(words);
    expect(snoozeBody(morning, now)).toEqual({ hours: (at(day, 9) - now) / 3600_000 });
  }
});

test("the morning choice is 9:00 on the clock when the clocks change that night", () => {
  process.env.TZ = "Europe/Berlin";
  // 18:00 to 9:00 is 15 hours, 14 when the clock goes forward (29 March 2026) and 16 when it goes back (25 October).
  for (const [now, end, hours] of [
    [at(28, 18, 0, 3), "2026-03-29T07:00:00.000Z", 14], [at(24, 18, 0, 10), "2026-10-25T08:00:00.000Z", 16],
    // In the changed night itself.
    [at(29, 0, 30, 3), "2026-03-29T07:00:00.000Z", 7.5], [at(25, 0, 30, 10), "2026-10-25T08:00:00.000Z", 9.5],
  ] as const) {
    expect(snoozeMorning(now).until).toBe(end);
    expect(snoozeBody(snoozeMorning(now), now)).toEqual({ hours });
  }
});

test("a menu open while midnight or 5:00 passes snoozes until the 9:00 it named", () => {
  const evening = snoozeMorning(at(25, 23, 59));
  expect(Date.parse(snoozeUntil(evening, at(26, 0, 1)))).toBe(at(26, 9));
  expect(snoozeWords(evening, at(26, 0, 1))).toBe("until 9:00 today");
  const night = snoozeMorning(at(26, 4, 59));
  expect(Date.parse(snoozeUntil(night, at(26, 5, 1)))).toBe(at(26, 9));
  expect(snoozeWords(night, at(26, 5, 1))).toBe("until 9:00 today");
  // Left open past that 9:00: the next one, in the end, the request and the words.
  expect(Date.parse(snoozeUntil(night, at(26, 10)))).toBe(at(27, 9));
  expect(snoozeBody(night, at(26, 10))).toEqual({ hours: 23 });
  expect(snoozeWords(night, at(26, 10))).toBe("until tomorrow 9:00");
});

test("how the short snoozes read: a morning over a day away says its time too", () => {
  const hour = Date.now();
  expect(snoozeEndText(snoozeUntil("hour", hour), hour)).toMatch(/^back in (60m|1h)$/);
  expect(snoozeBody("hour")).toEqual({ hours: 1 });
  expect(snoozeEndText(snoozeMorning(at(26, 7)).until, at(26, 7))).toBe("until tomorrow 9:00");
  // Saved a moment later than asked, as the server does.
  expect(snoozeEndText(new Date(at(27, 9) + 400).toISOString(), at(26, 7))).toBe("until tomorrow 9:00");
  expect(snoozeEndText(new Date(at(29, 9)).toISOString(), at(26, 7))).toBe("until 29 Dec");
});
