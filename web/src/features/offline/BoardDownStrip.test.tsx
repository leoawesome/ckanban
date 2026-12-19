import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { DownState } from "../../lib/boardDown";
import { BoardDownStrip } from "./BoardDownStrip";

const strip = (state: DownState) => renderToStaticMarkup(<BoardDownStrip state={state} />);

test("brief blips and recovery leave no warning", () => {
  expect(strip("checking")).toBe("");
  expect(strip("up")).toBe("");
});

test("the first warning announces connection loss and automatic retries", () => {
  const html = strip("down");
  expect(html).toContain('role="status"');
  expect(html).not.toMatch(/restart/i);
  expect(html).toContain("reach the board. Retrying automatically.");
});

test("prolonged silence offers connection checks and retry without guessing what happened", () => {
  const html = strip("gaveUp");
  expect(html).toContain('role="alert"');
  expect(html).not.toMatch(/restart|\d+ tries/i);
  expect(html).toContain("Check your connection");
  expect(html).toContain("computer running the board is online");
  expect(html).toContain("keep checking");
  expect(html).toContain("Try again");
});
