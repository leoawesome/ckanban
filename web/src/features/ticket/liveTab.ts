// Pure rules of the live picture of a task's browser tab (LiveTabCard.tsx): how often it refreshes, the address as
// shown, and the "live · 4 s ago" line.

/** Seconds between two pictures: 3 on desktop, 5 on phone (battery and data). */
export function liveEvery(phone: boolean): number {
  return phone ? 5 : 3;
}

/** The page address without "https://" and "www.", for the card's one line ("notion.so/Q4-report"). */
export function shortAddress(url: string): string {
  if (/^(data|blob):/.test(url)) return "A page the task made itself";
  const s = url.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "");
  return s.length > ADDRESS_MAX ? `${s.slice(0, ADDRESS_MAX - 1)}…` : s;
}

/** Longer addresses are cut (the full one is in the tooltip). */
const ADDRESS_MAX = 120;

/** The tab shows nothing yet (a new tab, or one the task cleared). */
export function emptyPage(url: string): boolean {
  return !url || url === "about:blank" || url.startsWith("chrome://newtab");
}

/**
 * "live · 4 s ago" while pictures keep coming; once the last one is older than three refreshes (the board or the browser
 * stopped answering), "last picture 2 min ago" instead, so an old picture never reads as live.
 */
export function liveLine(at: number, now: number, every: number): { live: boolean; text: string } {
  const s = Math.max(0, Math.round((now - at) / 1000));
  const age = s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ago`;
  return s <= every * 3 ? { live: true, text: `live · ${age}` } : { live: false, text: `last picture ${age}` };
}
