import { expect, test } from "bun:test";
import {
  pageCover,
  closePanel, loadPanels, MIGRATED_KEY, NO_PANELS, openPanel, PANEL_DEFAULT, PANEL_MAX, PANEL_MIN, PANELS, panelPlace, panelsKey,
  parsePanels, savedPanels, togglePanel, whereHint,
} from "./panelState";

const mem = (o: Record<string, string> = {}) => {
  const data = new Map(Object.entries(o));
  return { data, get: (k: string) => data.get(k) ?? null, set: (k: string, v: string) => void data.set(k, v), remove: (k: string) => void data.delete(k) };
};

test("the panels are Team, Terminal and Files, in that order", () => {
  expect(PANELS.map((p) => p.id)).toEqual(["team", "terminal", "files"]);
});

test("one panel at a time: opening another swaps it, its own icon closes it", () => {
  let s = openPanel(NO_PANELS, "terminal");
  expect(s.open).toBe("terminal");
  s = togglePanel(s, "team");
  expect(s.open).toBe("team");
  s = togglePanel(s, "team");
  expect(s.open).toBeNull();
  s = closePanel(openPanel(s, "files"));
  expect(s.open).toBeNull();
});

test("parsePanels keeps only the width; old saves with Changes, Claude or several panels load closed", () => {
  expect(parsePanels(null)).toBeNull();
  expect(parsePanels("{oops")).toBeNull();
  expect(parsePanels("7")).toBeNull();
  expect(parsePanels(JSON.stringify({ open: ["terminal", "changes", "claude", "team"], shown: true, folded: ["team"], shares: { terminal: 2 }, width: 500 })))
    .toEqual({ open: null, width: 500 });
  expect(parsePanels(JSON.stringify({ open: ["claude"], shown: true, width: "wide" }))).toEqual(NO_PANELS);
  expect(parsePanels(JSON.stringify({ open: "files", width: 600 }))).toEqual({ open: null, width: 600 });
});

test("loadPanels starts closed, keeps the board's width and clears the old keys once", () => {
  const s = mem({ "ckanban.dock.open": "1", "ckanban.sideChat.width": "520", [panelsKey("a")]: JSON.stringify({ open: ["changes"], shown: true, width: 480 }) });
  expect(loadPanels(s, "a")).toEqual({ open: null, width: 480 });
  expect(s.data.get(MIGRATED_KEY)).toBe("1");
  expect(s.data.has("ckanban.dock.open")).toBe(false);
  expect(s.data.has("ckanban.sideChat.width")).toBe(false);
  expect(loadPanels(s, "b")).toEqual(NO_PANELS);
});

test("savedPanels saves the width only", () => {
  expect(JSON.parse(savedPanels({ open: "team", width: 500 }))).toEqual({ width: 500 });
});

test("panelPlace sits left of the ticket panel and keeps the width within its limits", () => {
  expect(panelPlace(null, 1280, 0)).toEqual({ right: 0, width: PANEL_DEFAULT });
  expect(panelPlace(null, 1280, 600)).toEqual({ right: 600, width: PANEL_DEFAULT });
  expect(panelPlace(5000, 2400, 0).width).toBe(PANEL_MAX);
  expect(panelPlace(10, 1280, 0).width).toBe(PANEL_MIN);
  // Little room left of the ticket: the panel narrows, never under PANEL_MIN.
  expect(panelPlace(600, 1280, 800).width).toBe(1280 - 800 - 48);
  expect(panelPlace(600, 1280, 1000).width).toBe(PANEL_MIN);
  // No room at all: it keeps PANEL_MIN and slides over the ticket's left part, still inside the window.
  const p = panelPlace(null, 900, 800);
  expect(p.width).toBe(PANEL_MIN);
  expect(p.right + p.width).toBeLessThanOrEqual(900);
});

test("whereHint: Terminal and Files work in the board folder even with a ticket open", () => {
  expect(whereHint("terminal", null)).toBe("board folder");
  expect(whereHint("files", { worktree: "/x" })).toBe("board folder");
  expect(whereHint("files", { worktree: null })).toBe("board folder");
  expect(whereHint("team", { worktree: "/x" })).toBe("");
});

test("a page ends at an open panel, and keeps 640px on a narrow window", () => {
  expect(pageCover(440, 1280)).toBe(440);
  expect(pageCover(440, 900)).toBe(260);
  expect(pageCover(440, 600)).toBe(0);
});
