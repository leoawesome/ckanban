import { expect, test } from "bun:test";
import { CHAT_MIN, shownWidths, widest } from "./columnWidths";

test("both sides start at 300 and 380, and stay inside their limits", () => {
  expect(shownWidths({}, 1512, null)).toEqual({ mates: 300, tickets: 380 });
  expect(shownWidths({ mates: 90, tickets: 9000 }, 4000, null)).toEqual({ mates: 240, tickets: 720 });
});

test("a smaller window shows narrower columns: the tickets give way first, the chat never", () => {
  const saved = { mates: 480, tickets: 720 };
  expect(shownWidths(saved, 1800, null)).toEqual({ mates: 480, tickets: 720 });
  expect(shownWidths(saved, 1440, null)).toEqual({ mates: 480, tickets: 360 });
  expect(shownWidths(saved, 1280, null)).toEqual({ mates: 380, tickets: 300 });
  for (let room = 1280; room < 2200; room += 7) {
    const { mates, tickets } = shownWidths(saved, room, null);
    expect(room - mates - tickets).toBeGreaterThanOrEqual(CHAT_MIN);
  }
  expect(saved).toEqual({ mates: 480, tickets: 720 });
});

test("one side grows only into the room the other leaves", () => {
  expect(widest("mates", 1440, 380)).toBe(460);
  expect(widest("tickets", 1440, 300)).toBe(540);
});

test("a narrow window shows one side; too narrow for the dock's room, the chat keeps what it had", () => {
  expect(shownWidths({}, 1100, "tickets").tickets).toBe(380);
  expect(widest("tickets", 1100, null)).toBe(500);
  // 42% of the window, at least 320: the chat had 464 beside it.
  expect(shownWidths({ tickets: 720 }, 800, "tickets").tickets).toBe(336);
  expect(shownWidths({}, 740, "mates").mates).toBe(280);
});
