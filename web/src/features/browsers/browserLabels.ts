import type { BrowserPick, BrowsersState, ChromeBrowser } from "../../lib/api";

/** How a Chrome reads in menus: the user's name, else Claude in Chrome's own display name. */
export function chromeLabel(b: Pick<ChromeBrowser, "name" | "label"> | undefined): string {
  return b?.name || (b?.label ? `${b.label} (unnamed)` : "Unnamed Chrome");
}

/** The default board browser's name (a board with no list uses only this one). */
export function defaultName(state: BrowsersState): string | null {
  return state.boardBrowsers.find((b) => b.default)?.name ?? state.boardBrowsers[0]?.name ?? null;
}

/** How one chosen browser reads in a chip or list: its name, "(your own Chrome)" for an extension Chrome. */
export function pickLabel(p: BrowserPick, state: BrowsersState): string {
  if (p.kind === "any") return "Any board browser";
  if (p.kind === "ask") return "Your own Chrome (ask each time)";
  if (p.kind === "board") return state.boardBrowsers.find((b) => b.id === p.id)?.name ?? `${goneName(p)} (removed)`;
  const c = state.browsers.find((b) => b.deviceId === p.id);
  return c ? `${chromeLabel(c)} (your own Chrome)` : "A removed Chrome";
}

/** A saved list without the old "any board browser" pick (that choice is gone: it reads as no list). */
export function realPicks(list: BrowserPick[] | null | undefined): BrowserPick[] {
  return (list ?? []).filter((p) => p.kind !== "any");
}

/** A picked browser that no longer exists (a removed board browser, a forgotten Chrome). */
export function isGone(p: BrowserPick, state: BrowsersState): boolean {
  if (p.kind === "board") return !state.boardBrowsers.some((b) => b.id === p.id);
  if (p.kind === "chrome") return !state.browsers.some((b) => b.deviceId === p.id);
  return false;
}

/** A removed browser's name, guessed back from its id (a board browser's id is its name as a slug). */
export function goneName(p: BrowserPick): string {
  if (p.kind !== "board" || !p.id) return "A removed Chrome";
  const words = p.id.replace(/-+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "A removed browser";
}

/** "Fatt Interior, Everyday" for a board's list, or "Default only (Everyday)" for a board with none. */
export function allowedText(state: BrowsersState, boardList: BrowserPick[] | null | undefined, format: "standalone" | "inline" = "standalone"): string {
  const own = realPicks(boardList);
  if (!own.length) {
    const name = defaultName(state);
    if (!name) return "Default only";
    return format === "inline" ? name : `Default only (${name})`;
  }
  return own.filter((p) => !isGone(p, state)).map((p) => pickLabel(p, state)).join(", ");
}
