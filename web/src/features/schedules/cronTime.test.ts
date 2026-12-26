import { expect, test } from "bun:test";
import { pickTiming, readCron, writeCron } from "./cronTime";

test("a choice and a time give the code", () => {
  expect(writeCron({ kind: "weekdays", time: "08:00", day: "1" })).toBe("0 8 * * 1-5");
  expect(writeCron({ kind: "daily", time: "00:05", day: "1" })).toBe("5 0 * * *");
  expect(writeCron({ kind: "weekly", time: "17:30", day: "0" })).toBe("30 17 * * 0");
  expect(writeCron({ kind: "hourly", time: "17:30", day: "0" })).toBe("0 * * * *");
  // No time yet, or a code of one's own: nothing to write.
  expect(writeCron({ kind: "daily", time: "", day: "1" })).toBeNull();
  expect(writeCron({ kind: "custom", time: "09:00", day: "1" })).toBeNull();
});

test("a saved code opens as its choice", () => {
  expect(readCron("30 7 * * 1-5")).toMatchObject({ kind: "weekdays", time: "07:30" });
  expect(readCron("0 9 * * *")).toMatchObject({ kind: "daily", time: "09:00" });
  expect(readCron("05 08 * * *")).toMatchObject({ kind: "daily", time: "08:05" });
  expect(readCron(" 0 * * * * ")).toMatchObject({ kind: "hourly" });
  expect(readCron("15 23 * * 6")).toEqual({ kind: "weekly", time: "23:15", day: "6" });
  // Both 0 and 7 are Sunday.
  for (const day of ["0", "7"]) expect(readCron(`0 9 * * ${day}`)).toEqual({ kind: "weekly", time: "09:00", day: "0" });
});

test("every other code stays Custom", () => {
  for (const cron of ["0 10,14,18 * * *", "15 * * * *", "*/30 * * * *", "0 9 1 * *", "0 9 1 1 *", "0 9 * 1 *", "0 9 * * 1,3", "0 9 * * 8", "0 9 * * MON",
    "60 9 * * *", "0 24 * * *", "0 9 * *", "0 0 9 * * *", "@daily", ""]) {
    expect([cron, readCron(cron).kind]).toEqual([cron, "custom"]);
  }
});

test("another choice keeps the time, also one typed as a code", () => {
  const weekdays = readCron("30 7 * * 1-5");
  expect(pickTiming(weekdays, "weekly", "30 7 * * 1-5")).toEqual({ kind: "weekly", time: "07:30", day: "1" });
  expect(pickTiming({ kind: "custom", time: "09:00", day: "1" }, "daily", "20 6 * * 3")).toEqual({ kind: "daily", time: "06:20", day: "3" });
  expect(pickTiming({ kind: "custom", time: "09:00", day: "1" }, "weekly", "0 10,14 * * *")).toEqual({ kind: "weekly", time: "09:00", day: "1" });
});
