// What the user types into the address bar: an address, or words to look for.
import type { VisitedPage } from "../../lib/api";
import { shortUrl } from "./webTalk";

const PLACE = /^(localhost|\[[0-9a-f:]+\]|(\d{1,3}\.){3}\d{1,3}|([\p{L}\p{N}_-]+\.)+\p{L}[\p{L}\p{N}-]+)\.?(:\d+)?([/?#]|$)/iu;

/** Something with "://" is one too: the board says what it can't open. */
export function isAddress(text: string): boolean {
  const t = text.trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || (!/\s/.test(t) && (PLACE.test(t) || /^[\p{L}\p{N}-]+:\d+([/?#]|$)/iu.test(t)));
}

export const searchUrl = (words: string) => `https://www.google.com/search?q=${encodeURIComponent(words.trim())}`;

/**
 * Enter opens this page: the first one, when the words are part of its site's name ("ads" for app-ads.example.com).
 * `only`: the user picked this browser, so the first one of its own.
 */
export function enterPick(text: string, pages: VisitedPage[], only: string | null = null): number {
  const i = only === null ? 0 : pages.findIndex((p) => p.browser === only);
  return !isAddress(text) && pages[i]?.site ? i : -1;
}

/** `text` in pieces, those that match a typed word marked. Only where a word begins, as the board looks. */
export function marked(text: string, typed: string): { text: string; hit: boolean }[] {
  const words = typed.trim().split(/\s+/).map((w) => w.replace(/^[a-z]+:\/\/(www\.)?/i, "")).filter(Boolean);
  if (!words.length) return [{ text, hit: false }];
  const any = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const starts = new RegExp(`(?<![a-z0-9])(${any})`, "gi");
  // The board falls back to the middle of a word in the same way.
  const cut = text.split(starts.test(text) ? new RegExp(starts.source, "gi") : new RegExp(`(${any})`, "gi"));
  return cut.map((t, i) => ({ text: t, hit: i % 2 === 1 })).filter((x) => x.text);
}

/** How a page is named, and the line under it. */
export const pageLines = (p: VisitedPage) => ({ name: p.title || shortUrl(p.url), under: p.title ? shortUrl(p.url) : "" });

/** The pages by the day of their last visit, in the order they came. Chrome's sites stand apart: tasks may have opened them. */
export function byDay(pages: VisitedPage[], now = new Date()): { day: string; pages: VisitedPage[] }[] {
  const back = (n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n).toDateString();
  const out: { day: string; pages: VisitedPage[] }[] = [];
  for (const p of pages) {
    const d = new Date(p.at), s = d.toDateString();
    const day = !p.own ? "Sites in your browsers" : s === back(0) ? "Today" : s === back(1) ? "Yesterday" : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
    const last = out.find((x) => x.day === day);
    if (last) last.pages.push(p); else out.push({ day, pages: [p] });
  }
  return out;
}
