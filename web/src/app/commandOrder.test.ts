import { describe, expect, test } from "bun:test";
import { namesAction } from "./commandOrder";

describe("namesAction", () => {
  test("the whole label or its start names the action", () => {
    expect(namesAction("Board settings", "Board settings")).toBe(true);
    expect(namesAction("Board settings", "  board   SET ")).toBe(true);
  });
  test("a word inside the label names it", () => {
    expect(namesAction("Board settings", "settings")).toBe(true);
  });
  test("short, scattered or mid-word text does not", () => {
    expect(namesAction("Board settings", "bo")).toBe(false);
    expect(namesAction("Board settings", "bdst")).toBe(false);
    expect(namesAction("Board settings", "ettings")).toBe(false);
    expect(namesAction("Board settings", "")).toBe(false);
  });
});
