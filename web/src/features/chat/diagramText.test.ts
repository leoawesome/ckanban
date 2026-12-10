import { describe, expect, test } from "bun:test";
import { endsInOpenFence } from "./diagramText";

describe("endsInOpenFence", () => {
  test("a closed mermaid block is finished", () => {
    expect(endsInOpenFence("Plan:\n\n```mermaid\nflowchart LR\n A --> B\n```\n")).toBe(false);
  });
  test("a block still being written is open", () => {
    expect(endsInOpenFence("Plan:\n\n```mermaid\nflowchart LR\n A -->")).toBe(true);
  });
  test("plain text has no open block", () => {
    expect(endsInOpenFence("No code here")).toBe(false);
  });
  test("a shorter or different fence doesn't close a longer one", () => {
    expect(endsInOpenFence("````md\n```mermaid\nA-->B\n```\n")).toBe(true);
    expect(endsInOpenFence("~~~\ncode\n```\n")).toBe(true);
    expect(endsInOpenFence("````md\n```\n````")).toBe(false);
  });
  test("a fence followed by a language is an opener, not a closer", () => {
    expect(endsInOpenFence("```js\nx\n```mermaid\n")).toBe(true);
  });
});
